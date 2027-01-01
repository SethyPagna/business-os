// POS
/**
 * Point-of-Sale screen.
 * Sub-components (ProductCard, CartItem) are imported from
 * sibling files.
 *
 * Key features:
 *   - Multiple concurrent orders (tabs) so cashiers can hold up to 6 open orders
 *   - Fully scrollable cart panel
 *   - Collapsible customer and delivery sections
 *   - Inline "add new" modals for customers and delivery contacts
 *   - Receipt shown as an overlay
 *
 * Layout (desktop >= md):  [Products] | [Cart + Payment] side-by-side, full height.
 * Layout (mobile  < md):   Tab bar toggles between Products and Cart views.
 */

import Sentences from '../shared/Sentences.tsx'
import { Suspense, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react'
import { flushSync } from 'react-dom'
import { useSavingGate } from '../../utils/useSavingGate.ts'
import SavingBlockedNote from '../shared/SavingBlockedNote.tsx'
import KeyboardRoom from '../shared/KeyboardRoom.tsx'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { restoreUnresolvedPosCheckouts } from '../../utils/posUnresolvedCheckout.ts'
import { announceNewerRecord } from '../../utils/persistedRecordSchema.ts'
import { POS_ORDERS_SCHEMA, pickReadablePosOrders, posOrdersWriteTargets } from '../../utils/posOrdersSchema.ts'
import { useDebouncedValue } from '../../utils/useDebouncedValue.ts'
import { useBottomActionBar } from '../../utils/bottomActionBar.ts'
import { paymentCoversSaleTotal, resolvePaidSaleStatus } from '../../utils/saleStatusResolution.ts'
import ShoppingCart from 'lucide-react/dist/esm/icons/shopping-cart.js'
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
import { useApp, useLowStockConfig, useSync } from '../../AppContext'
import { effectiveLowStockThreshold } from '../../utils/lowStockSettings.ts'
import {
  DELIVERY_FEE_PAYER,
  CURRENCY,
  LAYOUT,
  EMPTY_CUSTOMER,
  createEmptyOrder,
} from '../../constants'
import ProductCard, { type ProductCardProduct } from './ProductCard.tsx'
import { createPosTrackingOwner, posTrackingFingerprint } from './posProductTracking.ts'
import CartItem     from './CartItem'
import ShiftGate, { EndShiftButton } from './ShiftGate'
import { useSharedShift } from './ShiftGate'
import CashShiftNote from '../shifts/CashShiftNote.tsx'
import { cashShiftNoteText, posCashShiftGate } from './posCashShiftGate.ts'
import { SHIFT_BRANCH_CHANGED_EVENT, SHIFT_STATE_CHANGED_EVENT } from './ShiftGate'
import ShiftHistoryPanel from '../shifts/ShiftHistoryPanel.tsx'
import PaginationControls, { POS_DEFAULT_PAGE_SIZE, TopPager } from '../shared/PaginationControls'
import ScanSearchButton from '../shared/ScanSearchButton'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import { useScannedQuery } from '../shared/useScannedQuery.ts'
import ScanMissNotice from '../shared/ScanMissNotice'
import InfoHint from '../shared/InfoHint'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { useIsPageActive } from '../shared/pageActivity'
import {
  buildProductsById,
  buildVariantChildrenByParentId,
  buildVisibleProductCards,
  getVariantChoices as getVariantChoicesForProduct,
  resolveCartPriceValues, addsNothingForWantOfDollars,
  getCartLineId,
  findMatchingCartLineIndex,
  applyManualDiscount,
  repricePromotionCartLines,
  quoteSaleCartLines,
  posV1BasketTotals,
  parsePosInternalAmount,
  posV1Tender,
  frozenPosPreview,
  sentPaymentRows,
  resolveWholesaleAutoRule,
  applyWholesaleAutoPricing,
  isSaleRecorded,
  findCheckoutBlocker,
  resolveChangeExchangeRate,
  resolvePosDisplayStock,
  type ManualDiscountType,
} from './posCore.ts'
import type { PromotionRule } from '../../utils/promotionRules.ts'
import { getClientDeviceInfo } from '../../utils/deviceInfo'
import { effectiveTaxRate } from '../../utils/taxSettings.ts'
import {
  beginTrackedRequest,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import type { QueryParams } from '../../api/query.ts'
import { normalizePriceValue } from '../../utils/pricing.ts'
import { cashierCollectKhr, cashierChangeKhr } from '../../utils/rielRounding.ts'
import { bankChangeQuestion, isCashPaymentMethod, parsePaymentMethodKinds } from '../../utils/paymentMethodKind.ts'
import { posExactRielTender, posRielCashRowIds } from './posRielCash.ts'
import { beginCartDrag, cartDragSavedWidth, cartProductsMinPx, dragCartWidth, fitCartWidth, measurePanelsRow, moveCartDrag, viewportProductsMinPx } from './posCartFit.ts'
import { aggregateInitialOptions } from '../../utils/initials.ts'
import AlphaIndexRail from '../shared/AlphaIndexRail'
import {
  buildProductLightboxState,
  getProductGalleryImages,
} from '../products/helpers/productGalleryHelpers.ts'
import { buildProductSearchTerms } from '../../utils/searchTerms.ts'
import { matchesSearchTermGroups } from '../../utils/searchMatch.ts'
import { findScanHit } from '../../utils/scanExactHit.ts'
import { posSearchDebounceMs } from '../../utils/posSearchDebounce.ts'
import { useTwinDismissals } from '../shared/useTwinDismissalsLoader.ts'
import { classifyScanMiss } from '../../utils/scanMiss.ts'
import { posCustomerSearchRequest } from './posCustomerSearch.ts'
import { catalogHasBarcode, isProductSearchTooShort, productSearchRequest, useProductSearchIndex } from '../../api/productSearchIndex.ts'
import { cartTotalQuantity } from '../../utils/addressPresets.ts'
import { isAdminControlUser } from '../../utils/permissions.ts'
import { toggleMultiValue, toggleMultiValues, matchesMulti, parseMultiValues } from '../../utils/multiSelect.ts'
import { buildProductBrandOptions } from '../products/helpers/productDisplayHelpers.ts'
import { buildProductSupplierOptions } from '../products/helpers/productSupplierOptions.ts'
import { getProductBatches } from '../../api/batchesTransport.ts'
import { resolveSaleBranch } from './productSheetState.ts'
import { branchCanSellNow } from '../../utils/branchRoles.ts'
import { localizeBranchRuleError } from '../../api/branchRuleErrors.ts'
import { saleSubmitRefusalText } from '../../api/saleSubmitErrors.ts'
import { cashShiftRefusalOutcome, saleRefusalReleaseKind } from './cashShiftRefusalRelease.ts'
import { changeWasTyped, typedChangeAmounts, typedChangeProblem } from './posActualChange.ts'
import { customerIsGone, customerSetAside, typedCustomerPatch, withoutGoneCustomer, type SetAsideCustomer } from './posOrderCustomer.ts'
import { newSaleRequestId, ordersFromOtherTab, savedSaleIsSent, savedSalePaidOtherwise, type OtherTabNews } from './posOrderTabs.ts'
import type { DiscountRequest } from '../../api/discountRequestTransport.ts'
import { cartAtPrice, cartDiscountLines, typedPriceFields } from './discountRequest.ts'
import { SaleDiscountRefusedError } from '../../utils/saleItemPricing.ts'
import { DiscountAnswerMark, useDiscountApproval } from './useDiscountApproval.tsx'
import { contactDisplayAddress, deliveryDisplayAddress } from '../contacts/contactOptionUtils.ts'
import { filterSelectableCustomerRows, isAnonymousCustomerIdentity, isSelectableCustomerIdentity } from '../../utils/customerIdentity.ts'
import type { BatchSelection } from '../../api/batchesTransport.ts'
import { captureActorReadScope, isActorReadScopeCurrent, assertActorSessionDispatchAllowed } from '../../api/actorReadScope.ts'
import { authenticatedOrganizationId, captureOfflineSaleOwner, frozenSaleOwnerStillCurrent, normalizeOfflineSaleOwner, organizationAssignedSince, stampOfflineSaleOwner, OFFLINE_OWNER_REVIEW_MESSAGE } from '../../api/offlineQueueOwnership.ts'
import { getStatusBadgeLabel } from '../sales/StatusBadge.tsx'
import { saleStatusDisplay } from '../../utils/saleStatusDisplay.ts'
import { useSaleMoneyCapability } from '../sales/useSaleMoneyCapability.ts'
import { saleSecurityFingerprint } from '../sales/saleSettlementConfig.ts'
import { canonicalSaleReceipt, frozenSaleCheckoutBody, SaleCheckoutRecoveryRequiredError } from '../../utils/saleMoneyV1.ts'
import { redeemPointsUnit, redeemUnitValueKhr, redeemUnitValueUsdLegacy, redeemUnitValueUsdV1 } from '../../utils/pointsRedemptionRule.ts'
import { divideMoney4, multiplyMoney4, nativeChangeAmounts, roundMoney2, roundMoney4, sellingPriceCeilCent, sellingPriceDivideCeilCent } from '../../utils/moneyPrecision.ts'
const Receipt = lazyRetry(() => import('../receipt/Receipt'), 'pos-receipt')
const ImageGalleryLightbox = lazyRetry(() => import('../shared/ImageGalleryLightbox'), 'pos-image-gallery-lightbox')
const FilterPanel = lazyRetry(() => import('./FilterPanel'), 'pos-filter-panel')
const ProductDetailSheet = lazyRetry(() => import('./ProductDetailSheet'), 'pos-product-detail-sheet')
const POSQuickAddModals = lazyRetry(() => import('./POSQuickAddModals'), 'pos-quick-add-modals')
const CustomerSourceModal = lazyRetry(() => import('../contacts/CustomerSourceModal'), 'pos-customer-source-modal')
const AddressPresetPicker = lazyRetry(() => import('./AddressPresetPicker'), 'pos-address-preset-picker')

const POS_CATALOG_LOAD_TIMEOUT_MS = 15000
const POS_CONTACT_OPTIONS_TIMEOUT_MS = 8000
const POS_FILTER_META_TIMEOUT_MS = 8000
const POS_CATEGORY_OPTIONS_TIMEOUT_MS = 8000
const POS_MEMBERSHIP_LOOKUP_TIMEOUT_MS = 12000
const POS_CUSTOMER_CREATE_TIMEOUT_MS = 12000
const POS_DELIVERY_CREATE_TIMEOUT_MS = 12000
// One short page per customer typeahead read. The dropdown lists the whole page
// in a scrolling box; a full page asks the person to type more.
const POS_CUSTOMER_PAGE_SIZE = 50
// Long enough that a full name typed at speed is one request, short enough
// that the list feels live.
const POS_CUSTOMER_SEARCH_DEBOUNCE_MS = 300
// Y2: 20s produced FALSE failures -- a Worker busy with an import apply can
// take longer than that to commit a sale, so the client reported an error
// while the sale landed (the user hit exactly this). The write is deduped
// server-side by client_request_id, so a longer wait + a safe-retry message
// beats a short race that lies about the outcome.
const POS_CHECKOUT_TIMEOUT_MS = 45000
import type { ContactOption } from '../contacts/contactOptionUtils'
// P7-a: quick-add saves through the SAME option serialization the full
// contact forms use, so a quick-added contact's phone/name/address land as a
// proper primary option row (editable later in the full form) instead of a
// bare string in the address column.
import { createContactOption, serializeContactOptions } from '../contacts/contactOptionUtils'
import {
  createSeparateContactDecision,
  readContactDuplicateDecisionError,
  resolveContactDuplicateSyncError,
  type ContactDuplicateCheck,
  type ContactDuplicateDecision,
  type ContactDuplicateMatch,
} from '../contacts/contactDuplicates.ts'

type ContactOptionUtilsModule = typeof import('../contacts/contactOptionUtils')

let contactOptionUtilsModulePromise: Promise<ContactOptionUtilsModule> | null = null

type PosSaleStatus = 'completed' | 'awaiting_payment' | 'awaiting_delivery'

const POS_STATUS_LABELS: Record<PosSaleStatus, string> = {
  completed: 'Completed',
  awaiting_payment: 'Not Paid', // Sep 22 2026 rename; the pack keys already say Not Paid / ប្រាក់ជំពាក់
  awaiting_delivery: 'Awaiting Delivery',
}

const POS_STATUS_TRANSLATION_KEYS: Record<PosSaleStatus, string> = {
  completed: 'status_completed',
  awaiting_payment: 'status_awaiting_payment',
  awaiting_delivery: 'status_awaiting_delivery',
}

function getPosStatusLabel(status: PosSaleStatus, t?: (key: string) => string): string {
  const key = POS_STATUS_TRANSLATION_KEYS[status]
  const translated = typeof t === 'function' ? t(key) : ''
  return translated && translated !== key ? translated : POS_STATUS_LABELS[status]
}

function loadContactOptionUtilsModule(): Promise<ContactOptionUtilsModule> {
  if (!contactOptionUtilsModulePromise) contactOptionUtilsModulePromise = import('../contacts/contactOptionUtils')
  return contactOptionUtilsModulePromise
}

type AppSettings = Record<string, unknown> & {
  customer_portal_redeem_points?: string | number
  customer_portal_redeem_value_khr?: string | number
  customer_portal_redeem_value_usd?: string | number
  language?: string
  pos_payment_methods?: string
  pos_payment_method_kinds?: string
  product_brand_options?: string
  tax_rate?: string | number
  tax_enabled?: string | number
}

type AppContextValue = {
  exchangeRate: number
  fmtKHR: (value: unknown) => string
  fmtUSD: (value: unknown) => string
  khrSymbol: string
  notify: (message: unknown, type?: string, duration?: number) => void
  settings: AppSettings
  t: (key: string) => string
  can: (section: string, action: string) => boolean
  usdSymbol: string
  user: { id?: string | number; name?: string; permissions?: string | Record<string, unknown>; role_permissions?: string | Record<string, unknown>; role_code?: string; organization_id?: number } | null
  authReady: boolean
  canWriteToServer?: boolean
  loadSettings: (options?: { force?: boolean }) => Promise<unknown>
}

type SyncContextValue = {
  syncChannel?: { channel?: string; ts?: unknown; source?: string | null } | null
}

async function parseContactOptions(raw: unknown): Promise<ContactOption[]> {
  const { parseStoredContactOptions } = await loadContactOptionUtilsModule()
  return parseStoredContactOptions(raw, { legacyField: 'address' })
}

type BranchRecord = {
  id: string | number
  is_active?: boolean
  is_default?: boolean
  name: string
  // Explicit operational role (NULL before the identity backfill: the name decides).
  role?: string | null
}

type CategoryRecord = {
  color?: string
  id?: string | number
  name: string
}

type BranchStockRecord = {
  branch_id?: string | number
  quantity?: string | number
}

type ProductGroupMeta = {
  groupKind?: string
  hasExplicitGroup?: boolean
  hasMultipleItems?: boolean
  maxSellingPriceUsd?: number
  minSellingPriceUsd?: number
  // The group's child rows, one per product record (an unmerged duplicate is
  // its own row), as the Products list shows them: what a scanned barcode is
  // matched against (findScanHit counts unmerged twins as one hit).
  rows?: ProductRecord[]
  stockTotal?: number
}

type ProductRecord = Record<string, unknown> & {
  __displayName?: string
  __groupChoices?: ProductRecord[]
  __groupKey?: string
  __groupMeta?: ProductGroupMeta
  __variantLabel?: string
  applied_price_khr?: number
  applied_price_usd?: number
  barcode?: string
  branch_id?: string | number | null
  branch_stock?: BranchStockRecord[]
  brand?: string
  cart_line_id?: string
  category?: string
  cost_price_khr?: string | number
  cost_price_usd?: string | number
  description?: string
  discount_label?: string
  tag_label?: string | null
  // Flat, non-batch expiry tracking -- distinct from the per-lot expiry
  // carried by the batch/lot system. See ProductDetailSheet.tsx.
  expiry_date?: string | null
  expiry_alert_days?: string | number
  id: string | number
  image_gallery?: string | string[]
  image_path?: string
  // D1 stores this as INTEGER 0/1, so it arrives as a number over the wire
  // even though `boolean` alone type-checked -- the mismatch is why the
  // `is_active !== 0` guard below needs the wider type to be honest.
  is_active?: boolean | number
  is_group?: boolean
  low_stock_threshold?: string | number
  name: string
  out_of_stock_threshold?: string | number
  parent_id?: string | number | null
  price_mode?: string
  display_price_mode?: 'selling' | 'wholesale'
  product_discount_khr?: number
  product_discount_label?: string
  product_discount_type?: string | null
  product_discount_usd?: number
  purchase_price_khr?: string | number
  purchase_price_usd?: string | number
  quantity?: number
  selling_price_khr?: string | number
  selling_price_usd?: string | number
  sku?: string
  // No special_price_* pair: the 2026-09-04 ruling retired the "VIP" tier and
  // the products route stopped selecting the columns, so they never arrive.
  wholesale_price_khr?: string | number
  wholesale_price_usd?: string | number
  stock_quantity?: string | number
  supplier?: string
  unit?: string
}

type CartLineRecord = ProductRecord & {
  applied_price_khr: number
  applied_price_usd: number
  // Price before any manual, cashier-entered discount -- the resolved
  // selling/special/promotion price. See posCore.ts's applyManualDiscount.
  base_price_usd?: number
  base_price_khr?: number
  manual_discount_type?: 'percent' | 'fixed' | null
  manual_discount_value?: number
  manual_discount_usd?: number
  manual_discount_khr?: number
  cart_line_id: string
  id: string | number
  name: string
  quantity: number
  // Present only when this line was added via the batch/expiry picker (see
  // ProductDetailSheet) -- the specific lot picked, and that lot's
  // remaining stock at pick time, used as this line's quantity ceiling
  // instead of the product's overall stock (see getDisplayStock/updateQty).
  batch_id?: number | null
  batch_label?: string | null
  batch_expiry_date?: string | null
  batch_available_quantity?: number
  // Explicitly chosen branch_stock remainder with no received-date identity.
  unlotted_stock?: boolean
  unlotted_available_quantity?: number
  // 11.9: this line draws from a damaged lot -- capped by that lot's
  // quantity_remaining, and the checkout sends damaged_lot_id so the
  // server consumes the LOT, never branch/batch stock.
  damaged_lot_id?: number | null
  damaged_lot_label?: string | null
  damaged_available_quantity?: number
}

type CustomerRecord = Record<string, unknown> & {
  address?: string
  email?: string
  id?: string | number | null
  membership_number?: string
  name: string
  phone?: string
  is_anonymous?: number | boolean | null
}

type DeliveryContactRecord = Record<string, unknown> & {
  address?: string
  area?: string
  id?: string | number | null
  name: string
  phone?: string
}

type CustomerFormState = {
  address: string
  gender?: string
  membership_number: string
  name: string
  phone: string
}

type DeliveryFormState = {
  area: string
  name: string
  phone: string
}

type PosOrder = Record<string, unknown> & {
  cart: CartLineRecord[]
  checkoutRequestId: string
  // The schema of the build that saved this order (utils/persistedRecordSchema.ts).
  schema?: number
  money_precision_version?: 0 | 1
  checkoutPayload?: Record<string, unknown>
  checkoutReviewRequestId?: string
  // The shop's exchange rate, when the refused sale quoted another one.
  checkoutReviewRate?: number
  /** The receipt an earlier press of this order saved before the order was changed. */
  earlierReceipt?: string
  /** The name of a customer who was taken off this order because they are no longer in Customers. */
  goneCustomer?: string
  /** The OK that was asked for this order's prices, and its answer. */
  discountRequest?: DiscountRequest
  customPayment?: boolean
  customer: CustomerRecord & {
    _baseCustomer?: CustomerRecord
    _optionLabel?: string
    _rawOptions?: string
  }
  customerSearch: string
  deliveryFeePaidBy: string
  deliveryFeeUsd: string
  deliveryActualCostUsd: string
  deliverySearch: string
  discountKhr: string
  discountUsd: string
  // Added alongside discountUsd/discountKhr for the percent-of-subtotal
  // discount mode (see discUsd/discKhr below) -- discountType defaults to
  // 'fixed' so existing carts/orders that never set it keep behaving
  // exactly as the USD/KHR fields already did.
  discountType: 'fixed' | 'percent'
  discountPercent: string
  id: string
  isDelivery: boolean
  label?: string
  // Whether this sale EARNS loyalty points. Optional with "on" semantics
  // (only an explicit false turns accrual off), so carts persisted before
  // the field existed keep the long-standing always-accrue behavior.
  loyaltyAccrual?: boolean
  membershipDiscountKhr: string
  membershipDiscountUsd: string
  membershipRedeemUnits: string
  paidKhr: string
  paidUsd: string
  // Y12: actual change handed back per currency (see constants.ts PosOrder).
  changeGivenUsd: string
  changeGivenKhr: string
  changeIsActual?: boolean
  paymentDetails: PaymentDetail[]
  paymentMethod: string
  selectedDelivery: DeliveryContactRecord | null
}

type PaymentDetail = {
  id: string
  method: string
  usd: string
  khr: string
}

type MembershipInfo = {
  customer?: { membership_number?: string }
  // `redeemableUnits` is the server's own answer to "how many whole units can
  // this member spend right now", and it is the single place the membership-
  // points switch is applied to spending. The till reads it rather than
  // dividing the balance itself -- see maxMembershipUnits.
  points?: { balance?: number; redeemableUnits?: number }
}

type ProductFilterMeta = {
  brands: string[]
  initials: Array<Record<string, unknown>>
  suppliers: string[]
}

type CatalogLoadOptions = {
  forceMetadata?: boolean
}

type ProductPayload = {
  filters?: Partial<ProductFilterMeta>
  initials?: unknown[]
  items?: ProductRecord[]
  total?: number
  // G1: active promotion rules ride every search/bootstrap payload.
  promotion_rules?: PromotionRule[]
}

// /api/products/bootstrap responds with the same envelope as
// searchProductsPayload() -- items/total/page/pageSize/totalPages -- plus
// filters/initials/branches layered on top. There has never been a
// top-level `products` key here; ProductPayload already models this
// shape (see loadCatalogData's use of payloadRecord.items below), so
// bootstrap's payload just extends it with the branches array.
type ProductBootstrapPayload = ProductPayload & {
  branches?: BranchRecord[]
}

type SaleResult = {
  error?: string
  id?: string | number
  receipt_number?: string
  receiptNumber?: string
  success?: boolean
}

type ImageLightboxState = {
  images: string[]
  index: number
  title: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeCategory(category: unknown): CategoryRecord | null {
  if (typeof category === 'string') {
    const name = category.trim()
    return name ? { name } : null
  }
  if (!isPlainRecord(category)) return null
  const name = String(category.name || '').trim()
  if (!name) return null
  return {
    color: typeof category.color === 'string' ? category.color : undefined,
    id: typeof category.id === 'string' || typeof category.id === 'number' ? category.id : name,
    name,
  }
}

let productReadTransportPromise: Promise<typeof import('../../api/productReadTransport.ts')> | null = null
let lookupTransportPromise: Promise<typeof import('../../api/lookupTransport.ts')> | null = null
let contactReadTransportPromise: Promise<typeof import('../../api/contactReadTransport.ts')> | null = null
let contactWriteTransportPromise: Promise<typeof import('../../api/contactWriteTransport.ts')> | null = null
let saleWriteTransportPromise: Promise<typeof import('../../api/salesTransport.ts')> | null = null

function getProductReadTransport(): Promise<typeof import('../../api/productReadTransport.ts')> {
  if (!productReadTransportPromise) productReadTransportPromise = import('../../api/productReadTransport.ts')
  return productReadTransportPromise
}

function getLookupTransport(): Promise<typeof import('../../api/lookupTransport.ts')> {
  if (!lookupTransportPromise) lookupTransportPromise = import('../../api/lookupTransport.ts')
  return lookupTransportPromise
}

function getContactReadTransport(): Promise<typeof import('../../api/contactReadTransport.ts')> {
  if (!contactReadTransportPromise) contactReadTransportPromise = import('../../api/contactReadTransport.ts')
  return contactReadTransportPromise
}

function getContactWriteTransport(): Promise<typeof import('../../api/contactWriteTransport.ts')> {
  if (!contactWriteTransportPromise) contactWriteTransportPromise = import('../../api/contactWriteTransport.ts')
  return contactWriteTransportPromise
}

function getSaleWriteTransport(): Promise<typeof import('../../api/salesTransport.ts')> {
  if (!saleWriteTransportPromise) saleWriteTransportPromise = import('../../api/salesTransport.ts')
  return saleWriteTransportPromise
}

async function loadPosProductBootstrap(query: QueryParams): Promise<ProductBootstrapPayload> {
  const { getProductBootstrap } = await getProductReadTransport()
  return getProductBootstrap(query) as Promise<ProductBootstrapPayload>
}

async function searchPosCatalogProducts(query: QueryParams): Promise<ProductPayload | ProductRecord[]> {
  const { searchProducts } = await getProductReadTransport()
  return searchProducts(query) as Promise<ProductPayload | ProductRecord[]>
}

async function loadPosProductFilters(query: QueryParams = {}): Promise<Partial<ProductFilterMeta>> {
  const { getProductFilters } = await getProductReadTransport()
  return getProductFilters(query) as Promise<Partial<ProductFilterMeta>>
}

async function loadPosCategories(): Promise<unknown[]> {
  const { getCategories } = await getLookupTransport()
  return getCategories() as Promise<unknown[]>
}

// The till never downloads the customer table. GET /api/customers with no
// query returns every column of every row plus a per-row loyalty
// aggregation -- measured at ~2.4 MB / ~4 s against 5,000 customers, the
// slowest request in the system -- and the picker only ever shows a
// handful of matches. So it asks the server the same question the person
// is asking: "who matches what I just typed", capped at one short page.
function toPosCustomerRows(data: unknown): CustomerRecord[] {
  // Paged reads answer { items, total, ... }; the offline fallback (the
  // local mirror, see contactReadTransport.ts) answers a plain array.
  if (Array.isArray(data)) return filterSelectableCustomerRows(data as CustomerRecord[])
  const items = (data as { items?: unknown } | null)?.items
  return Array.isArray(items) ? filterSelectableCustomerRows(items as CustomerRecord[]) : []
}

export function authoritativePosCustomerSuggestions(customers: CustomerRecord[], resultsQuery = '', inputQuery = resultsQuery): CustomerRecord[] {
  // `sales_picker` already applies the server's canonical name-word and phone
  // matching. Re-filtering that page with raw substring rules hides valid
  // reordered-name and formatted-phone matches. Query ownership still matters:
  // a completed page for A must disappear as soon as the input becomes B.
  if (!inputQuery.trim() || resultsQuery.trim() !== inputQuery.trim()) return []
  return customers.slice(0, POS_CUSTOMER_PAGE_SIZE)
}

async function searchPosCustomers(search: string): Promise<CustomerRecord[]> {
  const { getSalesCustomerPicker } = await getContactReadTransport()
  const data = await getSalesCustomerPicker({
    ...(search ? { search } : {}),
    page: 1,
    pageSize: POS_CUSTOMER_PAGE_SIZE,
  })
  return toPosCustomerRows(data)
}

/** The answer as it came. With requireFresh a list kept on the device never stands in for the server's own answer. */
async function readPosCustomersByIds(ids: string[], options: { requireFresh?: boolean } = {}): Promise<unknown> {
  const { getSalesCustomerPicker } = await getContactReadTransport()
  return getSalesCustomerPicker({ ids: ids.join(',') }, options)
}

// One bounded read for contacts already known by id -- the customer just
// created, or the existing owner of a phone number the till collided with.
// Backed by routes/contacts.ts's `ids=` filter (lib/contactIds.ts).
//
// The rows are re-checked against the ids that were asked for, and the
// caller gets ONLY those. Never trust the answer to be narrow: a read that
// fails falls back to the whole local mirror (contactReadTransport.ts's
// catch), and a Worker that predates `ids=` ignores the param and answers
// with the whole table. Both hand back a list whose FIRST row is simply
// the alphabetically-first customer -- and both call sites here take
// `[0]`, so without this filter a phone conflict would silently put a
// stranger on the sale.
async function loadPosCustomersByIds(ids: Array<string | number>): Promise<CustomerRecord[]> {
  const wanted = ids.map((id) => String(id ?? '').trim()).filter(Boolean)
  if (!wanted.length) return []
  const rows = toPosCustomerRows(await readPosCustomersByIds(wanted))
  const wantedSet = new Set(wanted)
  return rows.filter((row) => wantedSet.has(String(row?.id ?? '').trim()))
}

async function invalidatePosCustomerReads(): Promise<void> {
  const { invalidateCustomerReadCache } = await getContactReadTransport()
  invalidateCustomerReadCache()
}

async function loadPosDeliveryContacts(): Promise<DeliveryContactRecord[]> {
  const { getDeliveryContacts } = await getContactReadTransport()
  return getDeliveryContacts() as Promise<DeliveryContactRecord[]>
}

async function loadPosDeliveryContactsByIds(ids: Array<string | number>): Promise<DeliveryContactRecord[]> {
  const wanted = ids.map((id) => String(id ?? '').trim()).filter(Boolean)
  if (!wanted.length) return []
  const { getDeliveryContacts } = await getContactReadTransport()
  const data = await getDeliveryContacts({ ids: wanted.join(',') })
  const rows = Array.isArray(data) ? data : Array.isArray((data as { items?: unknown } | null)?.items) ? (data as { items: DeliveryContactRecord[] }).items : []
  const wantedSet = new Set(wanted)
  return rows.filter((row) => wantedSet.has(String(row?.id ?? '').trim()))
}

async function createPosCustomer(payload: CustomerFormState & { duplicateDecision?: ContactDuplicateDecision }): Promise<Partial<CustomerRecord>> {
  const { createCustomer } = await getContactWriteTransport()
  return createCustomer({ ...payload, source: 'pos' }) as Promise<Partial<CustomerRecord>>
}

async function createPosDeliveryContact(payload: DeliveryFormState & { duplicateDecision?: ContactDuplicateDecision; address?: string }): Promise<Partial<DeliveryContactRecord>> {
  const { createDeliveryContact } = await getContactWriteTransport()
  return createDeliveryContact(payload) as Promise<Partial<DeliveryContactRecord>>
}

async function lookupPosMembership(membershipNumber: string): Promise<MembershipInfo | null> {
  const { lookupCustomerMembership } = await getContactReadTransport()
  return lookupCustomerMembership(membershipNumber) as Promise<MembershipInfo | null>
}

export function resolveOrderLoyaltyAccrual(override: unknown, setting: unknown): boolean {
  const enabled = ['1', 'true', 'yes', 'on'].includes(String(setting ?? 'false').trim().toLowerCase())
  return enabled && override !== false
}

async function createPosSale(payload: Record<string, unknown>, scope = captureActorReadScope('pos-checkout')): Promise<SaleResult> {
  const { createSale } = await getSaleWriteTransport()
  assertActorSessionDispatchAllowed(scope)
  return createSale(payload) as Promise<SaleResult>
}

function assertPosCheckoutOwner(payload: Record<string, unknown> | undefined, user: AppContextValue['user']): void {
  const owner = normalizeOfflineSaleOwner(payload?.offline_owner)
  // Read the way the owner was: a person who has just signed in carries organizationId until the first server answer brings organization_id.
  if (!owner || owner.actor_id !== Number(user?.id) || !organizationAssignedSince(owner.organization_id, authenticatedOrganizationId(user ?? {}))
    || !frozenSaleOwnerStillCurrent(owner, captureOfflineSaleOwner())) throw new Error(OFFLINE_OWNER_REVIEW_MESSAGE)
}

function normalizeOrder(order: Partial<PosOrder> = {}, fallbackIndex = 1): PosOrder {
  const base = createEmptyOrder(fallbackIndex) as PosOrder
  const legacyDetail: PaymentDetail = {
    id: `payment-${fallbackIndex}-1`,
    method: String(order.paymentMethod || base.paymentMethod || 'Cash'),
    usd: String(order.paidUsd || ''),
    khr: String(order.paidKhr || ''),
  }
  const paymentDetails = Array.isArray(order.paymentDetails) && order.paymentDetails.length
    ? order.paymentDetails.map((detail, index) => ({
        id: String(detail?.id || `payment-${fallbackIndex}-${index + 1}`),
        method: String(detail?.method || base.paymentMethod || 'Cash'),
        usd: String(detail?.usd || ''),
        khr: String(detail?.khr || ''),
      }))
    : [legacyDetail]
  return {
    ...base,
    ...order,
    schema: POS_ORDERS_SCHEMA,
    cart: Array.isArray(order.cart) ? order.cart : base.cart,
    customer: { ...base.customer, ...(order.customer || {}) },
    paymentDetails,
    selectedDelivery: order.selectedDelivery || null,
  }
}

/** All an order holds, to tell whether another tab changed it. Its name is left out: the orders are numbered again whenever one is closed. */
function orderText(order: PosOrder): string {
  return JSON.stringify({ ...normalizeOrder(JSON.parse(JSON.stringify(order)) as Partial<PosOrder>), label: '' })
}

function getErrorMessage(error: unknown, fallback = 'Failed'): string {
  return error instanceof Error ? error.message : fallback
}

function asText(value: unknown): string {
  return String(value || '')
}

function asNumber(value: unknown): number {
  return Number(value || 0)
}

// iOS Safari with "Block All Cookies" (and older private-mode Safari)
// throws SecurityError on the very act of TOUCHING window.localStorage or
// window.sessionStorage -- not only on the getItem call -- so a bare
// `sessionStorage.getItem(...)` inside a useState initializer takes the whole
// till down to a blank page before a single product renders. Every storage
// access in this file goes through these three helpers instead. A till with
// blocked storage still renders and still sells; it only forgets its filters
// and cart drafts between visits. readPosDraft/writePosDraft below build on
// the same primitives so there is one guarded family here, not two.
type PosStore = 'local' | 'session'

function posStorage(kind: PosStore): Storage | null {
  try {
    return (kind === 'local' ? window.localStorage : window.sessionStorage) || null
  } catch {
    return null
  }
}

function readPosStorage(kind: PosStore, key: string): string | null {
  try {
    return posStorage(kind)?.getItem(key) ?? null
  } catch {
    return null
  }
}

function writePosStorage(kind: PosStore, key: string, value: string): void {
  try {
    posStorage(kind)?.setItem(key, value)
  } catch {
    // Blocked or quota-full: the value simply is not durable. Callers that
    // REQUIRE durability (checkout below) verify with a read-back instead of
    // trusting this call.
  }
}

function removePosStorage(kind: PosStore, key: string): void {
  try {
    posStorage(kind)?.removeItem(key)
  } catch {
    // Nothing to clean up if the store was never writable in the first place.
  }
}

function paymentMethodSummary(details: PaymentDetail[]): string {
  const methods = Array.from(new Set(details.map((detail) => detail.method.trim()).filter(Boolean)))
  return methods.join(' + ') || 'Cash'
}

const POS_CHECKOUT_SYNC_SOURCE = 'pos-checkout'

export default function POS() {
  const { t, user, authReady, notify, settings, fmtUSD, fmtKHR, usdSymbol, khrSymbol, exchangeRate: currentExchangeRate, can, loadSettings } = useApp() as AppContextValue
  const { blocked: savingBlocked, reason: savingBlockedText } = useSavingGate()
  const { askToConfirm, askForPassword, confirmDialog } = useConfirmDialog(t)
  const canAddCustomer = can('contacts', 'add')
  const canEditCustomer = can('contacts', 'edit')
  // Delivery contacts live in the same contacts section, so the same Add switch governs the rider quick-add.
  const canAddDeliveryContact = can('contacts', 'add')
  const moneyCapabilityEnabled = Boolean(user && authReady)
  const moneyCapability = useSaleMoneyCapability(moneyCapabilityEnabled, saleSecurityFingerprint(user, authReady))
  // The first catalog read waits for the capability answer (ready or failed) so
  // it asks for the right money version once instead of v0 then v1.
  // Latched: a later retry must not reload. Settling renews loadCatalogData, which re-runs the load effect once.
  const moneyCapabilitySettledRef = useRef(false)
  if (!moneyCapabilityEnabled || moneyCapability.ready || moneyCapability.failed) moneyCapabilitySettledRef.current = true
  const moneyCapabilitySettled = moneyCapabilitySettledRef.current
  // Settings > Stock Alerts. The till colours its grid and answers its stock
  // pills by the owner's number, offline included (the config rides the
  // settings map, which the offline snapshot already carries).
  const lowStockConfig = useLowStockConfig()
  const { syncChannel } = useSync() as SyncContextValue
  const isActive = useIsPageActive('pos')
  const posCopy = useCallback((en: string, km = en) => ((settings.language || 'en') === 'km' ? km : en), [settings.language])
  // localStorage survives an iOS Home Screen process eviction; sessionStorage
  // alone does not provide that durability. Scope cart drafts to the signed-in
  // user so another cashier on the same device never inherits them.
  const posStorageScope = String(user?.id || 'anonymous')
  const posOrdersStorageKey = `businessos_pos_orders_${posStorageScope}`
  const posActiveStorageKey = `businessos_pos_active_${posStorageScope}`
  const posCounterStorageKey = `businessos_pos_counter_${posStorageScope}`
  // The saved orders as this tab last read or wrote them: anything else found there came from another tab.
  const seenOrdersRef = useRef<string | null>(null)
  const ordersTakenRef = useRef(false)
  const readPosDraft = (key: string, legacyKey: string): string | null => (
    readPosStorage('local', key) || readPosStorage('session', key) || readPosStorage('session', legacyKey)
  )
  // Carts saved by a NEWER build (a rollback; another tab still on the new build) are not read under this build's rules and are
  // never overwritten by it (utils/persistedRecordSchema.ts): that store is skipped, the person is told once, and the other store
  // (this tab's sessionStorage) still carries this tab's work, which is also what a checkout's read-back accepts.
  const readPosOrders = (): string | null => {
    const picked = pickReadablePosOrders([readPosStorage('local', posOrdersStorageKey), readPosStorage('session', posOrdersStorageKey), readPosStorage('session', 'bos_pos_orders')])
    if (picked.sawNewer) announceNewerRecord('cart')
    return picked.raw
  }
  const posDraftTargets = (key: string) => (key === posOrdersStorageKey ? posOrdersWriteTargets(readPosStorage('local', key), readPosStorage('session', key)) : { local: true, session: true })
  const writePosDraft = (key: string, value: string): void => {
    const { local, session } = posDraftTargets(key)
    if (local) writePosStorage('local', key, value)
    if (session) writePosStorage('session', key, value)
    if (key === posOrdersStorageKey) seenOrdersRef.current = readPosStorage('local', key)
  }

// Remote data shared across all orders
  const [products,         setProducts]         = useState<ProductRecord[]>([])
  // True when the loaded page answered ranked ids from the shared search
  // index: the server returned exactly the match set, typos included, so
  // the page re-filter below must not re-match it with the older rules.
  const [catalogRanked,    setCatalogRanked]    = useState(false)
  // The search-params key (productSearchParamsKey) the loaded page was answered for. A scan's "no such
  // barcode" is only said once the page on screen answers that scan, not the query before it.
  const [catalogAnsweredKey, setCatalogAnsweredKey] = useState('')
  // G1: active promotion rules, refreshed with every catalog payload (the
  // search/bootstrap responses carry them) -- POS offline inherits the
  // last cached payload's rules the same way it inherits its products.
  const [promotionRules,   setPromotionRules]   = useState<PromotionRule[]>([])
  const [promotionReadVersion, setPromotionReadVersion] = useState<0 | 1 | null>(null)
  const [categories,       setCategories]       = useState<CategoryRecord[]>([])
  const [branches,         setBranches]         = useState<BranchRecord[]>([])
  const [customers,        setCustomers]        = useState<CustomerRecord[]>([])
  const [deliveryContacts, setDeliveryContacts] = useState<DeliveryContactRecord[]>([])
  const [defaultBranchId,  setDefaultBranchId]  = useState<string | number | null>(null)

// Product filter state is persisted in sessionStorage so navigation does not reset it
  // Persisted in sessionStorage like the other pos_* filters below --
  // was plain useState(''), so a full page reload (e.g. AppContext.tsx's
  // runtime-mismatch auto-reload on a fresh backend deploy) silently threw
  // away whatever the person had typed, while every OTHER filter dimension
  // survived the same reload. Reported as "sometimes it causes the page to
  // refresh thus losing search results".
  const [search,          setSearch]          = useState(() => readPosStorage('session', 'pos_search') || '')
  // AND/OR toggle restored (Aug 20 2026) -- no longer a standalone button
  // next to the search box (that's still gone, per the Aug 19 2026 UI
  // request), but reachable again from inside the Filter menu itself, via
  // buildSearchModeFilterSection (components/shared/SearchModeFilterOptions.tsx).
  // AND stays the default, matching the initial state below.
  const [searchMode, setSearchMode] = useState<'AND' | 'OR'>('AND')
  const [categoryFilter,  setCategoryFilter]  = useState(() => readPosStorage('session', 'pos_cat')      || 'all')
  const [brandFilter,     setBrandFilter]     = useState(() => readPosStorage('session', 'pos_brand')    || 'all')
  const [branchFilter,    setBranchFilter]    = useState(() => readPosStorage('session', 'pos_branch')   || 'all')
  const [stockFilter,     setStockFilter]     = useState(() => readPosStorage('session', 'pos_stock')    || 'all')
  const [groupFilter,     setGroupFilter]     = useState(() => readPosStorage('session', 'pos_group')    || 'all')
  const [supplierFilter,  setSupplierFilter]  = useState(() => readPosStorage('session', 'pos_supplier') || 'all')
  const [initialFilter,   setInitialFilter]   = useState(() => readPosStorage('session', 'pos_initial')  || 'all')
  const [filterOpen,      setFilterOpen]      = useState(false)

  const [productPage, setProductPage] = useState(1)
  const [productPageSize, setProductPageSize] = useState(POS_DEFAULT_PAGE_SIZE)
  const [productTotal, setProductTotal] = useState(0)
  const [productFilterMeta, setProductFilterMeta] = useState<ProductFilterMeta>({ brands: [], suppliers: [], initials: [] })
  const [catalogRefreshing, setCatalogRefreshing] = useState(false)
  // Surfaced when loadCatalogData's fetch actually fails (auth hiccup, timeout,
  // server error) -- previously this was only console.error'd, so a real
  // failure and "filters legitimately match nothing" looked identical to the
  // cashier: an empty grid with a generic "No data found" message and no way
  // to tell which one it was or how to recover.
  const [catalogLoadError, setCatalogLoadError] = useState('')
  const trackingOwner = useRef(createPosTrackingOwner())
  const trackingScope = trackingOwner.current.scope(JSON.stringify([isActive, posTrackingFingerprint(user, authReady, branchFilter)]))
  const trackingScopeRef = useRef(trackingScope)
  trackingScopeRef.current = trackingScope
  // Persist filter changes. Each setter now *toggles* the given value in/out
  // of a comma-joined multi-select set (passing 'all' clears the whole filter).
  const setPersistedCat      = (v: string) => { const next = toggleMultiValue(categoryFilter, v); writePosStorage('session', 'pos_cat',      next); setCategoryFilter(next) }
  // Batch variant of setPersistedCat -- applies one checked/unchecked state
  // to several category values at once (selecting a whole "Main - Sub"
  // hierarchical group from the Category filter in one tap, same as
  // Products/Inventory). See utils/multiSelect.ts's toggleMultiValues and
  // components/shared/CategoryFilterOptions.tsx.
  const setPersistedCatBatch = (values: string[], checked: boolean) => { const next = toggleMultiValues(categoryFilter, values, checked); writePosStorage('session', 'pos_cat', next); setCategoryFilter(next) }
  const setPersistedBrand    = (v: string) => { const next = toggleMultiValue(brandFilter,    v); writePosStorage('session', 'pos_brand',    next); setBrandFilter(next) }
  const setPersistedBranch   = (v: string) => { const next = toggleMultiValue(branchFilter,   v); writePosStorage('session', 'pos_branch', next); setBranchFilter(next); window.dispatchEvent(new Event(SHIFT_BRANCH_CHANGED_EVENT)) }
  const setPersistedStock    = (v: string) => { const next = toggleMultiValue(stockFilter,    v); writePosStorage('session', 'pos_stock',    next); setStockFilter(next) }
  const setPersistedGroup    = (v: string) => { const next = toggleMultiValue(groupFilter,    v); writePosStorage('session', 'pos_group',    next); setGroupFilter(next) }
  const setPersistedSupplier = (v: string) => { const next = toggleMultiValue(supplierFilter, v); writePosStorage('session', 'pos_supplier', next); setSupplierFilter(next) }
  const setPersistedInitial  = (v: string) => { writePosStorage('session', 'pos_initial',  v); setInitialFilter(v) }
  // A stale filter value (e.g. a category/brand/supplier that was renamed or
  // deleted, or an old branch selection) silently matches zero products
  // server-side forever, since these persist in sessionStorage across visits
  // -- and nothing else here re-validates them against the live catalog. This
  // resets every filter dimension in one action so a cashier isn't stuck
  // hunting for which one is the culprit.
  // Every filter but the search text, so a scan the filters hide keeps its code in the box and then shows.
  const clearPosFilterSelections = () => {
    ;['pos_cat', 'pos_brand', 'pos_branch', 'pos_stock', 'pos_group', 'pos_supplier', 'pos_initial'].forEach((key) => removePosStorage('session', key))
    setCategoryFilter('all')
    setBrandFilter('all')
    setBranchFilter('all')
    setStockFilter('all')
    setGroupFilter('all')
    setSupplierFilter('all')
    setInitialFilter('all')
  }
  // The empty-grid reset: the filters and the search text.
  const clearAllPosFilters = () => {
    setSearch('')
    removePosStorage('session', 'pos_search')
    clearPosFilterSelections()
  }
// Multi-order state
  // Restore orders from sessionStorage so navigating away and back preserves
  // all open orders, carts, customer info, and delivery details.
  const [orders, setOrders] = useState<PosOrder[]>(() => {
    restoreUnresolvedPosCheckouts(user, posStorageScope)
    try {
      const saved = readPosOrders()
      if (saved) {
        const parsed = JSON.parse(saved) as unknown
        if (Array.isArray(parsed) && parsed.length) return parsed.map((order, index) => normalizeOrder(order as Partial<PosOrder>, index + 1))
      }
    } catch {}
    return [normalizeOrder({}, 1)]
  })
  const [activeId, setActiveId] = useState<string | null>(() => {
    try {
      const saved = readPosDraft(posActiveStorageKey, 'bos_pos_active')
      if (saved) return saved
    } catch {}
    return null
  })
  const [orderCounter, setOrderCounter] = useState(() => {
    try { return parseInt(readPosDraft(posCounterStorageKey, 'bos_pos_counter') || '2', 10) } catch { return 2 }
  })

  // The currently visible order. Derived, not stored separately.
  const resolvedActiveId = activeId && orders.find(o => o.id === activeId) ? activeId : orders[0]?.id
  const active = orders.find(o => o.id === resolvedActiveId) || orders[0] || normalizeOrder({}, 1)
  const moneyVersion = active.money_precision_version === 1 ? 1 : 0
  const exchangeRate = active.checkoutRequestId && typeof active.checkoutPayload?.exchange_rate === 'number' && active.checkoutPayload.exchange_rate > 0 ? active.checkoutPayload.exchange_rate : currentExchangeRate
  // New capable carts need the unrounded v1 rule inputs before their first
  // item is quoted. An existing legacy cart keeps its original read policy.
  const catalogMoneyVersion = moneyCapability.ready && (moneyVersion === 1 || active.cart.length === 0) ? 1 : 0
  const catalogMoneyVersionRef = useRef(catalogMoneyVersion)
  catalogMoneyVersionRef.current = catalogMoneyVersion
  const ordersRef = useRef(orders)
  ordersRef.current = orders
  // The order open now, for work that ends later than the render it started in (a sale confirmed while another order is being served).
  const openOrderIdRef = useRef(resolvedActiveId)
  openOrderIdRef.current = resolvedActiveId
  const branchBatchValidationRef = useRef(new Map<string, number>())
  const loyaltyAccrual = resolveOrderLoyaltyAccrual(active.loyaltyAccrual, settings.loyalty_points_enabled)

// Sync payment method default when settings load
  useEffect(() => {
    if (!settings.pos_payment_methods) return
    try {
      const methods = JSON.parse(settings.pos_payment_methods)
      if (!methods.length) return
      const firstMethod = methods[0]
      // Update any orders still on the hardcoded 'Cash' default
      setOrders(prev => prev.map(o =>
        o.paymentMethod === 'Cash' && !o.customPayment && !o.cart.length
          ? {
              ...o,
              paymentMethod: firstMethod,
              paymentDetails: o.paymentDetails.map((detail) => ({
                ...detail,
                method: detail.method === 'Cash' ? firstMethod : detail.method,
              })),
            }
          : o
      ))
    } catch {}
  }, [settings.pos_payment_methods]) // eslint-disable-line

  // Persist whenever orders or activeId change. The state above was loaded
  // for ONE storage scope; when the scope changes (the till mounted before
  // the signed-in user resolved, or a different cashier signed in), the new
  // scope's saved drafts are loaded instead of being overwritten with the old
  // scope's carts. Writing first is what erased held orders overnight.
  const loadedDraftScopeRef = useRef(posStorageScope)
  const draftScopeChanged = loadedDraftScopeRef.current !== posStorageScope
  useEffect(() => {
    if (loadedDraftScopeRef.current === posStorageScope) return
    loadedDraftScopeRef.current = posStorageScope
    restoreUnresolvedPosCheckouts(user, posStorageScope)
    let nextOrders: PosOrder[] = [normalizeOrder({}, 1)]
    try {
      const saved = readPosOrders()
      const parsed = saved ? JSON.parse(saved) as unknown : null
      if (Array.isArray(parsed) && parsed.length) nextOrders = parsed.map((order, index) => normalizeOrder(order as Partial<PosOrder>, index + 1))
    } catch {}
    setOrders(nextOrders)
    setActiveId(readPosDraft(posActiveStorageKey, 'bos_pos_active'))
    setOrderCounter(parseInt(readPosDraft(posCounterStorageKey, 'bos_pos_counter') || '2', 10) || 2)
  }, [posStorageScope]) // eslint-disable-line react-hooks/exhaustive-deps
  // The till open twice: takes over what another tab has saved since, and answers what that did to the order open here ('' when there was nothing new).
  const takeOrdersFromOtherTab = (): OtherTabNews => {
    const raw = loadedDraftScopeRef.current === posStorageScope ? readPosStorage('local', posOrdersStorageKey) : null
    if (!raw || raw === seenOrdersRef.current) return ''
    seenOrdersRef.current = raw
    const shown = ordersRef.current.find(order => order.id === openOrderIdRef.current)
    try {
      const parsed = JSON.parse(pickReadablePosOrders([raw]).raw || 'null') as unknown
      if (!Array.isArray(parsed) || !parsed.length) return ''
      ordersRef.current = ordersFromOtherTab(ordersRef.current, parsed.map((order, index) => normalizeOrder(order as Partial<PosOrder>, index + 1)), checkoutInFlightRef.current)
    } catch { return '' }
    // An order the other tab opened again no longer waits for the answer this tab missed.
    for (const order of ordersRef.current) if (!order.checkoutRequestId) checkoutRequestIdsRef.current.delete(String(order.id))
    ordersTakenRef.current = true
    setOrders(ordersRef.current)
    if (!shown?.cart.length) return 'other'
    const saved = ordersRef.current.find(order => order.id === shown.id)
    if (!saved) return 'pos_order_finished_elsewhere'
    return orderText(saved) === orderText(shown) ? 'other' : 'pos_order_changed_elsewhere'
  }
  // What another tab did to the order open here, until the person in this tab has been told.
  const untoldNewsRef = useRef<OtherTabNews>('')
  const lookAtOtherTab = () => {
    const news = takeOrdersFromOtherTab()
    // The status window was opened for the order as it was: it must not record another order, nor this one as it is now.
    if (news === 'pos_order_finished_elsewhere' || (news === 'pos_order_changed_elsewhere' && showStatusPicker)) {
      setStatusPickerFor(null)
      if (untoldNewsRef.current !== 'pos_order_finished_elsewhere') untoldNewsRef.current = news
    }
    if (!untoldNewsRef.current || !document.hasFocus()) return
    notify(t(untoldNewsRef.current), 'info')
    untoldNewsRef.current = ''
  }
  const lookRef = useRef(lookAtOtherTab)
  lookRef.current = lookAtOtherTab
  useEffect(() => {
    // A sleeping tab hears no storage event, so it looks again when a person comes back to it.
    const look = (event: Event) => { if (event.type !== 'storage' || (event as StorageEvent).key === posOrdersStorageKey) lookRef.current() }
    window.addEventListener('storage', look)
    window.addEventListener('focus', look)
    document.addEventListener('visibilitychange', look)
    return () => { window.removeEventListener('storage', look); window.removeEventListener('focus', look); document.removeEventListener('visibilitychange', look) }
  }, [posOrdersStorageKey])
  useEffect(() => {
    // Orders taken over are written back only from the tab a person is in: two tabs with different prices loaded would otherwise rewrite each other for ever.
    if (ordersTakenRef.current && !document.hasFocus()) return
    ordersTakenRef.current = false
    if (draftScopeChanged) return
    writePosDraft(posOrdersStorageKey, JSON.stringify(orders))
  }, [orders, posOrdersStorageKey]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (draftScopeChanged) return
    if (resolvedActiveId) writePosDraft(posActiveStorageKey, resolvedActiveId)
  }, [resolvedActiveId, posActiveStorageKey]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (draftScopeChanged) return
    writePosDraft(posCounterStorageKey, String(orderCounter))
  }, [orderCounter, posCounterStorageKey]) // eslint-disable-line react-hooks/exhaustive-deps

  /** Apply a partial update to the active order. Mirrors React's setState signature. */
  const patchActive = useCallback((patch: Partial<PosOrder>) => {
    setOrders(prev => prev.map(o => o.id === resolvedActiveId && !o.checkoutRequestId ? { ...o, ...patch } : o))
  }, [resolvedActiveId])

  // A marker can arrive from the bounded offline mirror when this tab is
  // restored. Treat it as no selected profile before membership lookup or
  // checkout can reuse the stale customer payload.
  useEffect(() => {
    if (!isAnonymousCustomerIdentity(active.customer)) return
    patchActive({
      customer: { ...EMPTY_CUSTOMER },
      customerSearch: '',
      membershipDiscountUsd: '',
      membershipDiscountKhr: '',
      membershipRedeemUnits: '',
    })
  }, [active.customer, patchActive])

  const addNewOrder = () => {
    if (orders.length >= LAYOUT.MAX_CONCURRENT_ORDERS) {
      notify(t('pos_max_open_orders').replace('{count}', String(LAYOUT.MAX_CONCURRENT_ORDERS)), 'info')
      return
    }
    const nextNum = orders.length + 1
    const newOrder = normalizeOrder(createEmptyOrder(nextNum) as Partial<PosOrder>, nextNum)
    setOrders(prev => [...prev, newOrder])
    setActiveId(newOrder.id)
    setOrderCounter(nextNum + 1)
  }

  const closeOrder = (orderId: string, committed = false) => {
    const currentOrders = ordersRef.current
    if (!currentOrders.some(order => order.id === orderId)) return
    if (!committed && currentOrders.find(order => order.id === orderId)?.checkoutRequestId) {
      notify(t('money_checkout_recovery_required'), 'error')
      return
    }
    let nextOrders: PosOrder[]
    let nextActiveId: string
    let nextCounter: number
    if (currentOrders.length === 1) {
      const reset = normalizeOrder({}, 1)
      nextOrders = [reset]
      nextActiveId = String(reset.id)
      nextCounter = 2
    } else {
      const idx = currentOrders.findIndex(o => o.id === orderId)
      // Renumber labels sequentially so tabs always show Order 1, 2, 3...
      nextOrders = currentOrders.filter(o => o.id !== orderId).map((o, i) => ({ ...o, label: `Order ${i + 1}` }))
      // Closing the tab that is open moves focus to its left neighbour;
      // closing any other tab leaves the open one exactly where it was.
      const openId = openOrderIdRef.current
      nextActiveId = String(openId === orderId ? nextOrders[Math.max(0, idx - 1)].id : (openId || nextOrders[0].id))
      nextCounter = nextOrders.length + 1
    }
    // A COMMITTED close (the sale is recorded on the server) must be durable
    // before React renders it, exactly like handleCheckout persists the
    // pending request id before the POST. The three effects above write these
    // same keys AFTER React commits, so a render that crashes mid-commit --
    // the Chrome Translate removeChild class, Sentry BUSINESS-OS-1A -- left
    // storage still holding the recorded order WITH its checkoutRequestId:
    // the reload restored it, the amber recovery banner refused new items,
    // and every retry recovered the same receipt and crashed again. The
    // owner's report was "it works but seems not to close the order".
    // An uncommitted close keeps the effect-only path: there is no server
    // state to fall out of step with, and its refusal above is unchanged.
    if (committed) {
      ordersRef.current = nextOrders
      writePosDraft(posOrdersStorageKey, JSON.stringify(nextOrders))
      writePosDraft(posActiveStorageKey, nextActiveId)
      writePosDraft(posCounterStorageKey, String(nextCounter))
    }
    setOrders(nextOrders)
    setOrderCounter(nextCounter)
    setActiveId(nextActiveId)
  }

  /** The x of an order and Clear ask once when the order holds products. An order waiting for the answer to its sale is refused with its reason instead. */
  const askToEmptyOrder = async (orderId: string, action: 'close' | 'clear') => {
    const index = ordersRef.current.findIndex(order => order.id === orderId)
    const order = ordersRef.current[index]
    if (!order) return
    if (order.checkoutRequestId) return notify(t('money_checkout_recovery_required'), 'error')
    if (order.cart.length > 0) {
      const name = t('pos_order_n').replace('{n}', String(index + 1))
      const confirmed = await askToConfirm({
        title: t(action === 'close' ? 'pos_ask_remove_order' : 'pos_ask_clear_order').replace('{order}', name),
        message: t(order.cart.length === 1 ? 'pos_item_line' : 'pos_item_lines').replace('{count}', String(order.cart.length)),
        confirmLabel: t('remove'), danger: true,
      })
      if (!confirmed) return
    }
    if (action === 'close') closeOrder(orderId)
    else setOrders(previous => previous.map(entry => entry.id === orderId && !entry.checkoutRequestId ? { ...entry, cart: [] } : entry))
  }

// Collapsible section visibility
  const [showCustomer,  setShowCustomer]  = useState(false)
  const [showDelivery,  setShowDelivery]  = useState(false)

  // Auto-open the relevant section when the active order already has data
  useEffect(() => {
    if (active?.customer?.name)  setShowCustomer(true)
    if (active?.isDelivery)      setShowDelivery(true)
  }, [activeId]) // eslint-disable-line ??intentionally only on tab switch

// Autocomplete suggestions (UI-level, not per-order)
  const [customerSuggestions,  setCustomerSuggestions]  = useState<CustomerRecord[]>([])
  const [customerResultsQuery, setCustomerResultsQuery] = useState('')
  const [deliverySuggestions,  setDeliverySuggestions]  = useState<DeliveryContactRecord[]>([])
  const [showCustomerDrop,     setShowCustomerDrop]     = useState(false)
  const [showDeliveryDrop,     setShowDeliveryDrop]     = useState(false)

// Inline quick-add modals
  const [showAddCustomer,  setShowAddCustomer]  = useState(false)
  const [editingCustomerId, setEditingCustomerId] = useState<string | number | null>(null)
  const [newCustomerForm,  setNewCustomerForm]  = useState<CustomerFormState>({ name: '', membership_number: '', phone: '', address: '' })
  const [customerGenderRefused, setCustomerGenderRefused] = useState(false)
  const [savingCustomer,   setSavingCustomer]   = useState(false)
  const [customerDuplicateCheck, setCustomerDuplicateCheck] = useState<ContactDuplicateCheck | null>(null)

  const [showAddDelivery,  setShowAddDelivery]  = useState(false)
  const [newDeliveryForm,  setNewDeliveryForm]  = useState<DeliveryFormState>({ name: '', phone: '', area: '' })
  const [deliveryDuplicateCheck, setDeliveryDuplicateCheck] = useState<ContactDuplicateCheck | null>(null)

// Customer option picker shown after selecting a customer with multiple options
  const [customerOptionsList, setCustomerOptionsList] = useState<ContactOption[]>([])
  const [showOptionPicker,    setShowOptionPicker]    = useState(false)
  const [addressPresetTarget, setAddressPresetTarget] = useState<'order' | 'quick-customer' | null>(null)
  // Per held order, remember only the suffix this picker last applied. When
  // reopened, that exact suffix can be replaced while the cashier's typed
  // house/street prefix remains untouched. A manually changed address that no
  // longer ends with it is never stripped.
  const appliedAddressSuffixRef = useRef<Record<string, string>>({})
  const quickCustomerAddressSuffixRef = useRef('')
  const [savingDelivery,   setSavingDelivery]   = useState(false)

  const resetQuickCustomerAddressPreset = useCallback(() => {
    quickCustomerAddressSuffixRef.current = ''
    setAddressPresetTarget((target) => target === 'quick-customer' ? null : target)
  }, [])

  useEffect(() => { setCustomerDuplicateCheck(null) }, [newCustomerForm.name, newCustomerForm.phone, newCustomerForm.address, newCustomerForm.membership_number])
  useEffect(() => { setDeliveryDuplicateCheck(null) }, [newDeliveryForm.name, newDeliveryForm.phone, newDeliveryForm.area])

// Other UI state
  const [mobileView,       setMobileView]       = useState<'products' | 'cart'>('products')

  // Cart panel content view -- addresses a real user report: the cart
  // panel always showed product line-items and the customer/delivery/
  // discount/payment section as two separately-scrolling regions stacked
  // on top of each other, with no way to focus on just one or the other.
  // 'all' keeps that exact existing behavior (default, so nobody's layout
  // changes unless they actively pick something else). 'products'/'details'
  // let the person collapse to just the section they're working with --
  // each then gets the panel's full height instead of the items list
  // always taking the majority share and the details section always
  // being capped short. Persisted across visits the same way the other
  // POS display toggles (pos_cat, pos_branch, etc.) are.
  const [cartViewMode, setCartViewMode] = useState<'all' | 'products' | 'details'>(
    () => {
      const stored = readPosStorage('session', 'pos_cart_view')
      return stored === 'products' || stored === 'details' ? stored : 'all'
    },
  )
  const setPersistedCartViewMode = (mode: 'all' | 'products' | 'details') => {
    writePosStorage('session', 'pos_cart_view', mode)
    setCartViewMode(mode)
  }

  // Cart panel width -- draggable, persisted (desktop/tablet only; mobile
  // stays on the products/cart tab split above and never uses this). Was
  // previously a fixed width per breakpoint (22rem/26rem/30rem), which
  // meant a cart with many edited line items had no way to get more room
  // without the products panel shrinking to compensate -- this lets the
  // cashier drag the divider once and keep that width across sessions.
  const CART_WIDTH_STORAGE_KEY = 'pos_cart_width_px'
  const CART_WIDTH_DEFAULT_PX = 400   // wider default so a cart with a few
  // edited lines (branch/price/discount rows) doesn't need the drag straight
  // away; was 352 (the old md:w-[22rem] default)
  const CART_WIDTH_MIN_PX = 300
  const CART_WIDTH_MAX_PX = 860       // was 720 -- some cashiers want the cart
  // to take most of the screen while reconciling a large order
  const [cartWidthPx, setCartWidthPx] = useState<number>(() => {
    const stored = Number(readPosStorage('local', CART_WIDTH_STORAGE_KEY))
    return Number.isFinite(stored) && stored >= CART_WIDTH_MIN_PX && stored <= CART_WIDTH_MAX_PX
      ? stored
      : CART_WIDTH_DEFAULT_PX
  })
  const [cartResizing, setCartResizing] = useState(false)
  const mainPanelsRef = useRef<HTMLDivElement | null>(null)
  // Tracks whether we're above the md breakpoint, so the drag-resized cart
  // width (a px style, which always wins over the `w-full` class) only
  // ever applies on desktop/tablet -- on mobile the cart is a full-width
  // tab, not a side panel, and must never be squeezed to a fixed px width.
  const [isDesktopViewport, setIsDesktopViewport] = useState(() => window.matchMedia('(min-width: 768px)').matches)
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 768px)')
    const handleChange = () => setIsDesktopViewport(mq.matches)
    mq.addEventListener('change', handleChange)
    return () => mq.removeEventListener('change', handleChange)
  }, [])
  // Complete Sale is pinned to the bottom of the cart. While that cart is on screen (always beside the products from md
  // up; the Cart tab on a phone) the scroll buttons step aside and docked floats such as the notes tab sit just above it.
  // (The install band keeps off the whole till by page id: see pageHasBottomActionBar.)
  const [panelsRowFit, setPanelsRowFit] = useState({ rowPx: 0, productsMinPx: cartProductsMinPx(false) })
  useEffect(() => {
    const row = mainPanelsRef.current
    if (!row) return
    const measure = () => {
      const next = measurePanelsRow(row, (q) => window.matchMedia(q))
      setPanelsRowFit((prev) => (prev.rowPx === next.rowPx && prev.productsMinPx === next.productsMinPx ? prev : next))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    return () => observer.disconnect()
  }, [])
  const fittedCartWidthPx = fitCartWidth(panelsRowFit.rowPx, cartWidthPx, panelsRowFit.productsMinPx)
  const completeSaleRef = useRef<HTMLButtonElement | null>(null)
  useBottomActionBar({ visible: isActive && (isDesktopViewport || mobileView === 'cart'), actionRef: completeSaleRef })
  const clampCartWidth = useCallback((px: number) => {
    if (!mainPanelsRef.current) return Math.min(CART_WIDTH_MAX_PX, Math.max(CART_WIDTH_MIN_PX, px))
    const productsMinPx = viewportProductsMinPx((q) => window.matchMedia(q))
    return dragCartWidth(mainPanelsRef.current.getBoundingClientRect().width, px, productsMinPx, CART_WIDTH_MIN_PX, CART_WIDTH_MAX_PX)
  }, [])

  const startCartResize = useCallback((clientX: number) => {
    if (!mainPanelsRef.current) return
    const containerRect = mainPanelsRef.current.getBoundingClientRect()
    setCartResizing(true)
    const previousUserSelect = document.body.style.userSelect
    const previousCursor = document.body.style.cursor
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'

    let session = beginCartDrag(clientX)
    const handleMove = (moveClientX: number) => {
      const step = moveCartDrag(session, moveClientX, (x) => clampCartWidth(containerRect.right - x))
      session = step.session
      if (step.apply !== null) setCartWidthPx(step.apply)
    }
    const onMouseMove = (event: MouseEvent) => handleMove(event.clientX)
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches[0]) handleMove(event.touches[0].clientX)
    }
    const stop = () => {
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', stop)
      window.removeEventListener('touchmove', onTouchMove)
      window.removeEventListener('touchend', stop)
      document.body.style.userSelect = previousUserSelect
      document.body.style.cursor = previousCursor
      setCartResizing(false)
      const savedWidth = cartDragSavedWidth(session)
      if (savedWidth === null) return
      writePosStorage('local', CART_WIDTH_STORAGE_KEY, String(savedWidth))
    }
    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', stop)
    window.addEventListener('touchmove', onTouchMove, { passive: true })
    window.addEventListener('touchend', stop)
  }, [clampCartWidth])

  const resetCartWidth = useCallback(() => {
    setCartWidthPx(CART_WIDTH_DEFAULT_PX)
    writePosStorage('local', CART_WIDTH_STORAGE_KEY, String(CART_WIDTH_DEFAULT_PX))
  }, [])

  // --- Cart 'All' view: draggable products/details split (user, Aug 29:
  // "make the all in cart able to adjust down or up between details and
  // products"). In 'all' the product line-items (top) and the customer/
  // discount/delivery/payment summary (bottom) share the panel; the summary
  // was capped at a fixed 46% of the height. This lets the cashier drag the
  // divider UP (more details) or DOWN (more products) and remembers the ratio
  // across sessions -- the vertical-axis twin of the width resize above.
  // Clamped so neither pane can vanish.
  const CART_SPLIT_STORAGE_KEY = 'pos_cart_details_pct'
  const CART_SPLIT_DEFAULT_PCT = 46
  const CART_SPLIT_MIN_PCT = 22
  const CART_SPLIT_MAX_PCT = 78
  const cartPanelRef = useRef<HTMLDivElement | null>(null)
  const [cartDetailsPct, setCartDetailsPct] = useState<number>(() => {
    const stored = Number(readPosStorage('local', CART_SPLIT_STORAGE_KEY))
    return Number.isFinite(stored) && stored >= CART_SPLIT_MIN_PCT && stored <= CART_SPLIT_MAX_PCT
      ? stored
      : CART_SPLIT_DEFAULT_PCT
  })
  const [cartSplitResizing, setCartSplitResizing] = useState(false)
  const cartDetailsPctRef = useRef(cartDetailsPct)
  useEffect(() => { cartDetailsPctRef.current = cartDetailsPct }, [cartDetailsPct])
  const startCartSplitResize = useCallback((clientY: number) => {
    const panelHeight = cartPanelRef.current?.getBoundingClientRect().height || 0
    if (panelHeight <= 0) return
    const startY = clientY
    const startPct = cartDetailsPctRef.current
    setCartSplitResizing(true)
    const previousUserSelect = document.body.style.userSelect
    document.body.style.userSelect = 'none'
    const handleMove = (moveClientY: number) => {
      // Dragging up (smaller Y) grows the details pane; down shrinks it.
      const deltaPct = ((startY - moveClientY) / panelHeight) * 100
      setCartDetailsPct(Math.min(CART_SPLIT_MAX_PCT, Math.max(CART_SPLIT_MIN_PCT, startPct + deltaPct)))
    }
    const onMouseMove = (event: MouseEvent) => handleMove(event.clientY)
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches[0]) { event.preventDefault(); handleMove(event.touches[0].clientY) }
    }
    const stop = () => {
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', stop)
      window.removeEventListener('touchmove', onTouchMove)
      window.removeEventListener('touchend', stop)
      document.body.style.userSelect = previousUserSelect
      setCartSplitResizing(false)
      writePosStorage('local', CART_SPLIT_STORAGE_KEY, String(Math.round(cartDetailsPctRef.current)))
    }
    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', stop)
    window.addEventListener('touchmove', onTouchMove, { passive: false })
    window.addEventListener('touchend', stop)
  }, [])
  const resetCartSplit = useCallback(() => {
    setCartDetailsPct(CART_SPLIT_DEFAULT_PCT)
    writePosStorage('local', CART_SPLIT_STORAGE_KEY, String(CART_SPLIT_DEFAULT_PCT))
  }, [])

  const [detailProduct,    setDetailProduct]    = useState<ProductRecord | null>(null)
  const [loading,          setLoading]          = useState(false)
  const [contactOptionsReady, setContactOptionsReady] = useState(false)
  const [filterMetaReady, setFilterMetaReady] = useState(false)
  const [categoryOptionsReady, setCategoryOptionsReady] = useState(false)
  // The status window belongs to the order it was opened for; it closes when another order is the open one.
  const [statusPickerFor, setStatusPickerFor] = useState<string | null>(null)
  const showStatusPicker = statusPickerFor !== null && statusPickerFor === resolvedActiveId
  // The texts of the two change boxes when one was last left or Complete was pressed: only then is a wrong change marked.
  const [changeCheckedText, setChangeCheckedText] = useState('')
  const [membershipInfo,   setMembershipInfo]   = useState<MembershipInfo | null>(null)
  const [membershipLoading, setMembershipLoading] = useState(false)
  const [membershipError,  setMembershipError]  = useState('')
  const [imageLightbox, setImageLightbox] = useState<ImageLightboxState | null>(null)

  // Completed receipts shown as overlay modals (queue so multiple can stack)
  const [receiptQueue, setReceiptQueue] = useState<Record<string, unknown>[]>([])

  const searchRef = useRef<HTMLInputElement | null>(null)
  const productScrollRef = useRef<HTMLDivElement | null>(null)
  // The code of a scan whose exact match has not been shown yet. A scan only
  // fills the search; once its single match is on screen the card is scrolled
  // to and (desktop) focused, and this is cleared. Typing clears it too.
  const pendingScanRef = useRef<string | null>(null)
  const catalogRequestRef = useRef(0)
  const catalogLoadPromiseRef = useRef<Promise<{ prods: ProductRecord[] } | null> | null>(null)
  const pendingCatalogLoadRef = useRef<{ label: string, options?: CatalogLoadOptions } | null>(null)
  const latestLoadCatalogRef = useRef<((label?: string, options?: CatalogLoadOptions) => Promise<{ prods: ProductRecord[] } | null>) | null>(null)
  const catalogMetadataLoadedRef = useRef(false)
  const catalogMetadataScopeRef = useRef('')
  const catalogLoadedOnceRef = useRef(false)
  const handledSyncRef = useRef(syncChannel)
  const categoryOptionsLoadedRef = useRef(false)
  const categoryOptionsRequestRef = useRef(0)
  const filterMetaLoadedRef = useRef(false)
  const filterMetaRequestRef = useRef(0)
  const customerRequestRef = useRef(0)
  const deliveryRequestRef = useRef(0)
  // The customer term the picker is currently showing results for, kept in
  // a ref so the sync-push effect can re-run that search without listing
  // customerSearch among its dependencies (see its comment).
  const customerSearchRef = useRef('')
  const customerPickerOpenRef = useRef(false)
  const deliveryOptionsLoadedRef = useRef(false)
  const membershipRequestRef = useRef(0)
  const savingCustomerRef = useRef(false)
  const savingDeliveryRef = useRef(false)
  const checkoutInFlightRef = useRef(false)
  // Y2: per-order idempotency key for checkout -- kept across failed/timed-out
  // attempts (so a retry dedupes server-side), cleared on success.
  const checkoutRequestIdsRef = useRef(new Map<string, string>())
  // Tax only applies when the owner's switch is on (S4-30). With the switch
  // never set this is identical to the old `tax_rate/100`, so nothing changes
  // for an existing shop; once it is turned off the rate stops applying without
  // the rate itself having to be wiped and re-typed later.
  const taxRate   = effectiveTaxRate(settings.tax_enabled, settings.tax_rate)
  // Settings > POS Settings > "Show Discount in Cart" (pos_show_item_discount).
  // Unset/anything but the literal string 'false' means shown -- same
  // default-on convention as the notifications toggles in Settings.tsx.
  const showItemDiscountInCart = asText(settings.pos_show_item_discount ?? 'true') !== 'false'
  // Settings > POS Settings > "Automatic Wholesale Price". Default OFF (the
  // rule resolver enforces that), so a shop that never opens the setting
  // prices exactly as it did before this shipped. Memoised on the two raw
  // setting values so the reprice effect below has a stable dependency.
  const wholesaleAutoRule = useMemo(
    () => resolveWholesaleAutoRule(settings as Record<string, unknown>),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [settings.pos_wholesale_auto_enabled, settings.pos_wholesale_auto_min_qty],
  )
  const redeemPointsStep = redeemPointsUnit(settings.customer_portal_redeem_points)
  // Cents precision, NOT whole dollars (Part-77, money audit): the old
  // Math.round here turned a configured $0.50-per-step into $1 (double the
  // redemption value) and $0.25 into $0 -- the member's points were still
  // burned (membership_points_redeemed is sent regardless) for a $0 discount.
  const redeemValueUsdStep = moneyVersion === 1 ? redeemUnitValueUsdV1(settings.customer_portal_redeem_value_usd) : redeemUnitValueUsdLegacy(settings.customer_portal_redeem_value_usd)
  const redeemValueKhrStep = redeemUnitValueKhr(settings.customer_portal_redeem_value_khr, exchangeRate)
  // Change (money handed back to the customer) converts at its OWN exchange
  // rate, separate from the main rate used for everything else -- the same way
  // loyalty redemption has its own rate (business rule, Aug 31 2026). Falls
  // back to the main rate until an admin sets change_exchange_rate in Settings.
  const changeExchangeRate = resolveChangeExchangeRate(settings.change_exchange_rate, exchangeRate)
  const debouncedProductSearch = useDebouncedValue(search, posSearchDebounceMs(search, pendingScanRef.current))
  // G37: the typed text is matched on this device by the shared search core
  // and sent as ranked ids; the server text search stays the fallback.
  const searchIndexGeneration = useProductSearchIndex(isActive)
  const searchTooShort = isProductSearchTooShort(debouncedProductSearch)
  const lastSearchParamsKeyRef = useRef('{}')
  // The metrics label of the text search; kept out of the key so the index finishing its load sends nothing again.
  const searchLabelRef = useRef<Record<string, string>>({})
  const productSearchParamsKey = useMemo(
    () => {
      if (isProductSearchTooShort(debouncedProductSearch)) return lastSearchParamsKeyRef.current
      const request = productSearchRequest(debouncedProductSearch, { mode: searchMode })
      searchLabelRef.current = request.label
      const key = JSON.stringify(request.params)
      lastSearchParamsKeyRef.current = key
      return key
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [debouncedProductSearch, searchMode, searchIndexGeneration],
  )
  const hasProductDiscoveryQuery = useMemo(
    () => String(debouncedProductSearch || '').trim().length > 0 || initialFilter !== 'all',
    [debouncedProductSearch, initialFilter],
  )
  const productCountLabel = useMemo(() => {
    if (stockFilter === 'all' && !hasProductDiscoveryQuery) return t('products') || 'products'
    if (stockFilter === 'positive' || stockFilter === 'in_stock') return t('products') || 'products'
    if (stockFilter === 'low') return t('low_stock') || 'low-stock products'
    if (stockFilter === 'out' || stockFilter === 'out_of_stock') return t('out_of_stock') || 'no-stock products'
    return t('products') || 'products'
  }, [hasProductDiscoveryQuery, stockFilter, t])

  // The server includes stocked inactive rows so legacy inconsistencies cannot hide inventory.
  const applyCatalogProducts = useCallback((prods: ProductRecord[]) => {
    setProducts(Array.isArray(prods) ? prods.filter(Boolean) : [])
  }, [])

  const applyCategoryOptions = useCallback((cats: unknown[]) => {
    // Alphabetical by default, same as posBrands (buildProductBrandOptions
    // sorts) and posSuppliers (buildProductSupplierOptions sorts) -- this
    // was the one list still rendering in raw backend order.
    setCategories(
      Array.isArray(cats)
        ? cats.map(normalizeCategory).filter((category): category is CategoryRecord => Boolean(category))
          .sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')))
        : [],
    )
  }, [])

  const applyBranchMetadata = useCallback((brs: BranchRecord[]) => {
    const activeBranches = Array.isArray(brs) ? brs.filter((branch) => branch?.is_active) : []
    setBranches(activeBranches)
    setDefaultBranchId((current) => {
      if (current && activeBranches.some((branch) => Number(branch.id) === Number(current))) {
        return current
      }
      const fallbackBranch = activeBranches.find((branch) => branch.is_default) || activeBranches[0]
      return fallbackBranch ? fallbackBranch.id : null
    })
  }, [])

  const applyProductFilterMeta = useCallback((filters: Record<string, unknown>, fallbackInitials: unknown[] = []) => {
    setProductFilterMeta({
      brands: Array.isArray(filters?.brands) ? filters.brands as string[] : [],
      suppliers: Array.isArray(filters?.suppliers) ? filters.suppliers as string[] : [],
      initials: aggregateInitialOptions((filters?.initials || fallbackInitials) as Array<Record<string, unknown>>),
    })
  }, [])

  // Filters are persisted in sessionStorage across visits (see setPersistedBranch
  // etc. above) so a value picked in a previous session -- a branch that's since
  // been deactivated/deleted, a brand/category/supplier that was renamed -- can
  // stick around and silently match zero products *forever*, with no error and
  // no visible reason: the grid just looks permanently empty ("No data found")
  // while server-side counts (alphabet bar, brand/category lists) look fine,
  // because those are computed from the live catalog, not from this stale
  // client-side selection. This re-validates every multi-select filter dimension
  // against what the server actually returned as soon as branches/metadata load,
  // dropping any selected value that no longer exists rather than letting it
  // quietly zero out the grid on every subsequent visit.
  useEffect(() => {
    if (!catalogLoadedOnceRef.current) return
    const activeBranchIds = new Set((branches || []).map((b) => Number(b?.id)))
    const knownBrands = new Set((productFilterMeta.brands || []).map((v) => String(v).toLowerCase()))
    const knownSuppliers = new Set((productFilterMeta.suppliers || []).map((v) => String(v).toLowerCase()))
    const knownCategories = new Set((categories || []).map((c) => String(c?.name || '').toLowerCase()).filter(Boolean))

    const pruneBranch = (raw: string): string => {
      const kept = parseMultiValues(raw).filter((v) => activeBranchIds.has(parseInt(v, 10)))
      return kept.length ? kept.join(',') : 'all'
    }
    const pruneAgainst = (raw: string, known: Set<string>): string => {
      if (!known.size) return raw // metadata for this dimension hasn't loaded yet -- don't guess
      const kept = parseMultiValues(raw).filter((v) => known.has(v.toLowerCase()))
      return kept.length ? kept.join(',') : 'all'
    }

    const nextBranch = pruneBranch(branchFilter)
    if (nextBranch !== branchFilter) {
      writePosStorage('session', 'pos_branch', nextBranch)
      setBranchFilter(nextBranch)
      window.dispatchEvent(new Event(SHIFT_BRANCH_CHANGED_EVENT))
    }
    const nextBrand = pruneAgainst(brandFilter, knownBrands)
    if (nextBrand !== brandFilter) {
      writePosStorage('session', 'pos_brand', nextBrand)
      setBrandFilter(nextBrand)
    }
    const nextSupplier = pruneAgainst(supplierFilter, knownSuppliers)
    if (nextSupplier !== supplierFilter) {
      writePosStorage('session', 'pos_supplier', nextSupplier)
      setSupplierFilter(nextSupplier)
    }
    const nextCategory = pruneAgainst(categoryFilter, knownCategories)
    if (nextCategory !== categoryFilter) {
      writePosStorage('session', 'pos_cat', nextCategory)
      setCategoryFilter(nextCategory)
    }
    // Deliberately only keyed on the *metadata* inputs (branches, brands,
    // suppliers, categories) -- not on the filter values themselves, or this
    // would fight the user's own filter clicks by re-running and "correcting"
    // a value they just picked.
  }, [branches, categories, productFilterMeta.brands, productFilterMeta.suppliers])

  const loadCatalogData = useCallback(async (label = 'POS catalog data', options: CatalogLoadOptions = {}) => {
    if (catalogLoadPromiseRef.current) {
      pendingCatalogLoadRef.current = {
        label,
        options: {
          forceMetadata: Boolean(options.forceMetadata || pendingCatalogLoadRef.current?.options?.forceMetadata),
        },
      }
      return catalogLoadPromiseRef.current
    }
    const requestId = beginTrackedRequest(catalogRequestRef)
    setCatalogRefreshing(true)
    const promise = (async () => {
      try {
        const effectiveStockState = stockFilter === 'all' ? '' : stockFilter
        const productQuery = {
          page: productPage,
          pageSize: productPageSize,
          ...(JSON.parse(productSearchParamsKey) as Record<string, string>),
          ...searchLabelRef.current,
          searchMode,
          category: categoryFilter === 'all' ? '' : categoryFilter,
          brand: brandFilter === 'all' ? '' : brandFilter,
          supplier: supplierFilter === 'all' ? '' : supplierFilter,
          branchId: branchFilter === 'all' ? '' : branchFilter,
          stockState: effectiveStockState,
          groupState: groupFilter === 'all' ? '' : groupFilter,
          initial: initialFilter === 'all' ? '' : initialFilter,
          sort: 'name_asc',
          include: 'branch_stock,images,family',
          metadata: '0',
          // Which page is asking. The server gates each surface on that
          // page's OWN permission and only applies the Products-page
          // image-only field restriction to the products surface -- so a
          // Products-page display permission can no longer reach POS. See
          // routes/products.ts's parseProductReadSurface. Declaring a surface
          // cannot escalate: without the `pos` permission this is refused
          // outright rather than silently downgraded.
          surface: 'pos',
          money_precision_version: catalogMoneyVersion,
        } satisfies QueryParams
        const metadataScope = JSON.stringify([
          productQuery.branchId, productQuery.brand, productQuery.category,
          productQuery.supplier, productQuery.stockState, productQuery.groupState,
          productQuery.money_precision_version,
        ])
        const scopeChanged = catalogMetadataScopeRef.current !== metadataScope
        const shouldLoadMetadata = Boolean(options.forceMetadata || !catalogMetadataLoadedRef.current || scopeChanged)
        const [productPayload, metadataPayload] = await withLoaderTimeout(
          () => shouldLoadMetadata
            ? loadPosProductBootstrap(productQuery)
              .then((bootstrapPayload) => [
                bootstrapPayload || {},
                Array.isArray(bootstrapPayload?.branches) ? bootstrapPayload.branches : null,
              ] as [ProductPayload | ProductRecord[], BranchRecord[] | null])
            : Promise.all([
              searchPosCatalogProducts(productQuery),
              Promise.resolve(null),
            ]),
          label,
          POS_CATALOG_LOAD_TIMEOUT_MS,
        )
        if (!isTrackedRequestCurrent(catalogRequestRef, requestId) || catalogMoneyVersionRef.current !== catalogMoneyVersion) return null
        const payloadRecord = isPlainRecord(productPayload) ? productPayload : {}
        const prods = Array.isArray(payloadRecord.items)
          ? payloadRecord.items as ProductRecord[]
          : (Array.isArray(productPayload) ? productPayload : [])
        setCatalogRanked(Boolean((productQuery as Record<string, unknown>).rankIds))
        setCatalogAnsweredKey(productSearchParamsKey)
        applyCatalogProducts(prods)
        if (Array.isArray(payloadRecord.promotion_rules)) {
          setPromotionRules(payloadRecord.promotion_rules as PromotionRule[])
          setPromotionReadVersion(catalogMoneyVersion)
        }
        setProductTotal(Number(payloadRecord.total ?? prods.length) || 0)
        setCatalogLoadError('')
        catalogLoadedOnceRef.current = true
        if (Array.isArray(metadataPayload)) {
          applyBranchMetadata(metadataPayload as BranchRecord[])
          catalogMetadataLoadedRef.current = true
          catalogMetadataScopeRef.current = metadataScope
          const filters = isPlainRecord(payloadRecord.filters) ? payloadRecord.filters : {}
          applyProductFilterMeta(filters, payloadRecord.initials || [])
        } else if (isPlainRecord(payloadRecord.filters) || Array.isArray(payloadRecord.initials)) {
          applyProductFilterMeta(isPlainRecord(payloadRecord.filters) ? payloadRecord.filters : {}, payloadRecord.initials || [])
        }
        return { prods }
      } catch (error) {
        if (!isTrackedRequestCurrent(catalogRequestRef, requestId)) return null
        console.error('[POS] catalog load failed:', getErrorMessage(error))
        setCatalogLoadError(getErrorMessage(error, posCopy('Could not load products', 'មិនអាចផ្ទុកទំនិញបានទេ')))
        return null
      } finally {
        if (isTrackedRequestCurrent(catalogRequestRef, requestId)) {
          setCatalogRefreshing(false)
        }
      }
    })()
    const wrappedPromise = promise.finally(() => {
      if (catalogLoadPromiseRef.current === wrappedPromise) {
        catalogLoadPromiseRef.current = null
      }
      const pending = pendingCatalogLoadRef.current
      if (pending) {
        pendingCatalogLoadRef.current = null
        queueMicrotask(() => {
          const nextLoad = latestLoadCatalogRef.current || loadCatalogData
          nextLoad(pending.label, pending.options).catch(() => {})
        })
      }
    })
    catalogLoadPromiseRef.current = wrappedPromise
    return wrappedPromise
  }, [applyBranchMetadata, applyCatalogProducts, applyProductFilterMeta, branchFilter, brandFilter, categoryFilter, productSearchParamsKey, groupFilter, initialFilter, productPage, productPageSize, searchMode, stockFilter, supplierFilter, catalogMoneyVersion, moneyCapabilitySettled])

  useEffect(() => {
    latestLoadCatalogRef.current = loadCatalogData
  }, [loadCatalogData])

  // `search` is the term the person has typed; '' loads the first page of
  // the name-ordered list so an untouched picker still shows something.
  // Either way this is one bounded page, never the whole table.
  const loadCustomers = useCallback(async (label = 'POS customers', search = '') => {
    const requestId = beginTrackedRequest(customerRequestRef)
    try {
      const rows = await withLoaderTimeout(() => searchPosCustomers(search), label, POS_CONTACT_OPTIONS_TIMEOUT_MS)
      if (!isTrackedRequestCurrent(customerRequestRef, requestId)) return null
      const nextCustomers = Array.isArray(rows) ? rows : []
      setCustomers(nextCustomers)
      setCustomerResultsQuery(search.trim())
      return nextCustomers
    } catch (error) {
      if (!isTrackedRequestCurrent(customerRequestRef, requestId)) return null
      console.error('[POS] customers load failed:', getErrorMessage(error))
      return null
    }
  }, [])

  const loadDeliveryContacts = useCallback(async (label = 'POS delivery contacts') => {
    const requestId = beginTrackedRequest(deliveryRequestRef)
    try {
      const data = await withLoaderTimeout(() => loadPosDeliveryContacts(), label, POS_CONTACT_OPTIONS_TIMEOUT_MS)
      if (!isTrackedRequestCurrent(deliveryRequestRef, requestId)) return null
      const nextContacts = Array.isArray(data) ? data : []
      setDeliveryContacts(nextContacts)
      deliveryOptionsLoadedRef.current = true
      return nextContacts
    } catch (error) {
      if (!isTrackedRequestCurrent(deliveryRequestRef, requestId)) return null
      console.error('[POS] delivery contacts load failed:', getErrorMessage(error))
      return null
    }
  }, [])

  const loadCategoryOptions = useCallback(async (label = 'POS categories') => {
    if (categoryOptionsLoadedRef.current) return null
    const requestId = beginTrackedRequest(categoryOptionsRequestRef)
    try {
      const data = await withLoaderTimeout(() => loadPosCategories(), label, POS_CATEGORY_OPTIONS_TIMEOUT_MS)
      if (!isTrackedRequestCurrent(categoryOptionsRequestRef, requestId)) return null
      applyCategoryOptions(Array.isArray(data) ? data : [])
      categoryOptionsLoadedRef.current = true
      return Array.isArray(data) ? data : []
    } catch (error) {
      if (!isTrackedRequestCurrent(categoryOptionsRequestRef, requestId)) return null
      console.error('[POS] categories load failed:', getErrorMessage(error))
      // Reported as "no Category filter in the filter menu": on failure,
      // categoryOptionsLoadedRef.current stays false (correct, so a retry
      // is still possible) but categoryOptionsReady was already flipped
      // true to get us into this function in the first place -- without
      // resetting it back to false here, the two effects that drive
      // loadCategoryOptions (both keyed on categoryOptionsReady *changing*
      // to true, not merely being true) would never fire again after one
      // failed attempt, since React bails out of state updates/effects
      // when the value doesn't actually change. That permanently hid the
      // Category section (FilterPanel.tsx only renders it when
      // categories.length > 0) after a single transient error, with
      // nothing in the UI explaining why and no way to recover short of a
      // full page reload. Resetting it here lets the next catalog refresh
      // or filter-panel reopen flip it false -> true again and retry.
      setCategoryOptionsReady(false)
      return null
    }
  }, [applyCategoryOptions])

  const loadMembershipInfo = useCallback(async (
    membershipNumber: string,
    label = 'POS membership lookup',
  ) => {
    const requestId = beginTrackedRequest(membershipRequestRef)
    setMembershipLoading(true)
    setMembershipError('')
    try {
      const data = await withLoaderTimeout(
        () => lookupPosMembership(membershipNumber),
        label,
        POS_MEMBERSHIP_LOOKUP_TIMEOUT_MS,
      )
      if (!isTrackedRequestCurrent(membershipRequestRef, requestId)) return null
      setMembershipInfo(data || null)
      if (!data) setMembershipError(t('pos_membership_not_found'))
      return data || null
    } catch (error) {
      if (!isTrackedRequestCurrent(membershipRequestRef, requestId)) return null
      setMembershipInfo(null)
      setMembershipError(getErrorMessage(error, t('pos_membership_lookup_failed')))
      return null
    } finally {
      if (isTrackedRequestCurrent(membershipRequestRef, requestId)) {
        setMembershipLoading(false)
      }
    }
  }, [t])

// Initial data load. NOTE: this effect's dependency array is `[isActive,
// loadCatalogData]`, and `loadCatalogData` is a useCallback that's recreated
// on every filter/search/page change (see its own dependency list above) --
// so despite the "Initial" name/comment, this effect actually re-fires on
// *every* filter change too, which is the intended way this reloads the grid
// whenever a filter changes without needing to list every filter here again.
// The bug was `searchRef.current?.focus()` living in that same body: it ran
// on every one of those re-fires, not just the real initial activation --
// so picking any option in the Groups (or branch/brand/category/stock/
// supplier) filter popover yanked keyboard focus back to the search box on
// every click, which can scroll the input into view and reposition/disrupt
// the still-open filter popover (PortalMenu repositions on scroll) right as
// the user is trying to pick something. Root cause for the reported
// "Groups filter -- not showing, slow, just refreshing" symptom: split the
// one-time focus behavior out into its own effect keyed only on `isActive`,
// so it still runs once when the POS tab opens but no longer fires on every
// subsequent filter-driven reload.
  useEffect(() => {
    if (!isActive) {
      setContactOptionsReady(false)
      setFilterMetaReady(false)
      setCategoryOptionsReady(false)
      invalidateTrackedRequest(catalogRequestRef)
      catalogLoadPromiseRef.current = null
      pendingCatalogLoadRef.current = null
      invalidateTrackedRequest(categoryOptionsRequestRef)
      invalidateTrackedRequest(filterMetaRequestRef)
      invalidateTrackedRequest(customerRequestRef)
      invalidateTrackedRequest(deliveryRequestRef)
      invalidateTrackedRequest(membershipRequestRef)
      setMembershipLoading(false)
      return
    }

    if (!moneyCapabilitySettledRef.current) return
    void loadCatalogData('POS catalog')
  }, [isActive, loadCatalogData])

  // Focus the search box once when the POS tab becomes active -- not on
  // every subsequent filter-driven reload above (see that effect's comment).
  // Desktop only, same reasoning as addToCart's refocus below: this is for
  // the physical-keyboard/barcode-scanner workflow, and popping the mobile
  // on-screen keyboard the instant the tab opens (before anyone's tapped
  // the search box themselves) is unwanted there.
  useEffect(() => {
    if (!isActive || !isDesktopViewport) return
    searchRef.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally
    // keyed only on isActive/isDesktopViewport; refocusing on every
    // loadCatalogData identity change (i.e. every filter/search/page
    // change) is the bug this fixes.
  }, [isActive, isDesktopViewport])

  useEffect(() => {
    if (!isActive) {
      setCategoryOptionsReady(false)
      return undefined
    }
    // Categories feed the filter panel and the stale-filter prune. Closed panel
    // and no persisted category filter: nothing reads them, so do not fetch.
    if (!catalogLoadedOnceRef.current || catalogRefreshing || categoryOptionsLoadedRef.current || categoryFilter === 'all') return undefined
    setCategoryOptionsReady(true)
    return undefined
  }, [catalogRefreshing, categoryFilter, isActive])

  useEffect(() => {
    if (!isActive || !filterOpen || categoryOptionsLoadedRef.current) return
    setCategoryOptionsReady(true)
  }, [filterOpen, isActive])

  useEffect(() => {
    if (!isActive || !categoryOptionsReady || categoryOptionsLoadedRef.current) return
    void loadCategoryOptions('POS initial categories')
  }, [categoryOptionsReady, isActive, loadCategoryOptions])

  useEffect(() => {
    if (!isActive) {
      setContactOptionsReady(false)
      return undefined
    }
    // Customer and courier tables can grow far beyond the first product
    // window. They are optional checkout helpers, so do not put two broad
    // contact reads on the catalog's critical path. Wake the relevant list
    // only when its compact section (or create dialog) is actually opened.
    const needsCustomerOptions = showCustomer || showAddCustomer
    const needsDeliveryOptions = (showDelivery && Boolean(active?.isDelivery)) || showAddDelivery
    if (needsCustomerOptions || needsDeliveryOptions) setContactOptionsReady(true)
    return undefined
  }, [active?.isDelivery, isActive, showAddCustomer, showAddDelivery, showCustomer, showDelivery])

  useEffect(() => {
    if (!isActive || !contactOptionsReady) return
    const tasks: Promise<unknown>[] = []
    if (((showDelivery && Boolean(active?.isDelivery)) || showAddDelivery) && !deliveryOptionsLoadedRef.current) {
      tasks.push(loadDeliveryContacts('POS delivery options on demand'))
    }
    if (tasks.length) void Promise.allSettled(tasks)
  }, [active?.isDelivery, contactOptionsReady, isActive, loadDeliveryContacts, showAddDelivery, showDelivery])

  customerSearchRef.current = String(active?.customerSearch || '').trim()
  customerPickerOpenRef.current = showCustomer && showCustomerDrop
  // Customer typeahead: one debounced, bounded server read per search term
  // while the picker is open and two characters are typed. This replaced
  // a single "load every customer once, then filter in memory" read -- fine
  // at a few hundred contacts, ruinous at thousands, and the reason an
  // unfiltered /api/customers showed up in the production logs.
  useEffect(() => {
    if (!isActive || !contactOptionsReady) return undefined
    // Asks only while the person is in the box: picking a customer closes the
    // drop and writes the name into the box, which must not search that name;
    // clicking back into the box opens it again and searches then.
    const search = posCustomerSearchRequest(active?.customerSearch || '', showCustomer && showCustomerDrop)
    if (search === null) return undefined
    const timer = window.setTimeout(() => {
      void loadCustomers('POS customer search', search)
    }, POS_CUSTOMER_SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [active?.customerSearch, contactOptionsReady, isActive, loadCustomers, showCustomer, showCustomerDrop])

  useEffect(() => {
    if (!isActive) {
      setFilterMetaReady(false)
      return undefined
    }
    if (!catalogLoadedOnceRef.current || catalogRefreshing || filterMetaLoadedRef.current) return undefined
    setFilterMetaReady(true)
    return undefined
  }, [catalogRefreshing, isActive])

  useEffect(() => {
    if (!isActive || !filterMetaReady || filterMetaLoadedRef.current) return
    filterMetaLoadedRef.current = true
    const requestId = beginTrackedRequest(filterMetaRequestRef)
    const scopedQuery = {
      branchId: branchFilter === 'all' ? '' : branchFilter,
      brand: brandFilter === 'all' ? '' : brandFilter,
      category: categoryFilter === 'all' ? '' : categoryFilter,
      supplier: supplierFilter === 'all' ? '' : supplierFilter,
      stockState: stockFilter === 'all' ? '' : stockFilter,
      groupState: groupFilter === 'all' ? '' : groupFilter,
    } satisfies QueryParams
    void withLoaderTimeout(() => loadPosProductFilters(scopedQuery), 'POS product filters', POS_FILTER_META_TIMEOUT_MS).then((filters) => {
      if (!isTrackedRequestCurrent(filterMetaRequestRef, requestId)) return
      applyProductFilterMeta(isPlainRecord(filters) ? filters : {}, [])
    }).catch(() => {})
  }, [applyProductFilterMeta, branchFilter, brandFilter, categoryFilter, filterMetaReady, groupFilter, isActive, stockFilter, supplierFilter])

// Sync-push reload when another device changes data
  useEffect(() => {
    if (!isActive || !syncChannel) return
    // This effect also re-runs on filter/panel changes with the same stale event;
    // each pushed event is acted on once.
    if (handledSyncRef.current === syncChannel) return
    handledSyncRef.current = syncChannel
    const { channel } = syncChannel
    // This till's own completed sale already reloaded the catalog in finishRecorded.
    if (syncChannel.source === POS_CHECKOUT_SYNC_SOURCE && (channel === 'inventory' || channel === 'sales')) return
    if (channel === 'products' || channel === 'branches' || channel === 'categories' || channel === 'settings') {
      filterMetaLoadedRef.current = false
      setFilterMetaReady(false)
      invalidateTrackedRequest(filterMetaRequestRef)
      if (channel === 'categories') {
        categoryOptionsLoadedRef.current = false
        setCategoryOptionsReady(Boolean(filterOpen))
        invalidateTrackedRequest(categoryOptionsRequestRef)
      }
      void loadCatalogData('POS sync catalog', { forceMetadata: channel === 'branches' || channel === 'settings' })
    }
    if (channel === 'inventory' || channel === 'sales' || channel === 'returns') {
      // Stock moved on another device/till (adjustment, transfer, sale, or
      // return) -- refresh so the grid's stock badges/quantities here don't
      // go stale and risk overselling at checkout. Metadata (categories/
      // branches) is unaffected, so no forceMetadata here.
      void loadCatalogData('POS sync stock')
    }
    if (channel === 'customers') {
      // Re-run the SAME search the picker is showing, not a bare list read.
      // Read through a ref: putting customerSearch in this effect's deps
      // would re-run the whole sync branch (catalog reloads included) on
      // every keystroke.
      void (async () => {
        await invalidatePosCustomerReads()
        const selected = ordersRef.current.find((order) => order.id === resolvedActiveId)?.customer
        if (selected?.id != null) {
          // A read that fails or takes too long answers null, which says nothing about the customer: the order keeps it.
          const answer = await withLoaderTimeout(
            () => readPosCustomersByIds([String(selected.id)], { requireFresh: true }),
            'POS selected customer refresh',
            POS_CONTACT_OPTIONS_TIMEOUT_MS,
          ).catch(() => null)
          const order = ordersRef.current.find((entry) => entry.id === resolvedActiveId)
          if (order && customerIsGone(answer, selected.id) && withoutGoneCustomer(order, selected.id)) {
            setOrders((previous) => previous.map((entry) => (entry.id === order.id && withoutGoneCustomer(entry, selected.id)) || entry))
            sayCustomerGone(order.customer.name)
          }
        }
        const openSearch = posCustomerSearchRequest(customerSearchRef.current, customerPickerOpenRef.current)
        if (openSearch !== null) await loadCustomers('POS sync customers', openSearch)
      })()
    }
    if (channel === 'deliveryContacts' && deliveryOptionsLoadedRef.current) {
      void loadDeliveryContacts('POS sync delivery contacts')
    }
  }, [filterOpen, isActive, loadCatalogData, loadCustomers, loadDeliveryContacts, syncChannel])

  useEffect(() => () => {
    invalidateTrackedRequest(catalogRequestRef)
    catalogLoadPromiseRef.current = null
    pendingCatalogLoadRef.current = null
    invalidateTrackedRequest(categoryOptionsRequestRef)
    invalidateTrackedRequest(filterMetaRequestRef)
    invalidateTrackedRequest(customerRequestRef)
    invalidateTrackedRequest(deliveryRequestRef)
    invalidateTrackedRequest(membershipRequestRef)
  }, [])

// Customer autocomplete
  useEffect(() => {
    setCustomerSuggestions(authoritativePosCustomerSuggestions(customers, customerResultsQuery, active?.customerSearch || ''))
  }, [active?.customerSearch, customerResultsQuery, customers])

  // Said until another customer is chosen or typed.
  const customerGoneHere = Boolean(active.goneCustomer && active.customer.id == null && !active.customerSearch)
  const customerSectionRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (customerGoneHere) customerSectionRef.current?.scrollIntoView({ block: 'nearest' })
  }, [customerGoneHere])
  const customerAsideRef = useRef<SetAsideCustomer | null>(null)
  const changeCustomerSearch = (value: string): void => {
    // Invalidate before the debounce starts the next request. Otherwise the
    // preceding query's row remains selectable during the debounce/network gap.
    invalidateTrackedRequest(customerRequestRef)
    setCustomerResultsQuery('')
    setCustomerSuggestions([])
    customerAsideRef.current = customerSetAside(active, value, customerAsideRef.current)
    const patch = typedCustomerPatch(active, value, customerAsideRef.current)
    patchActive(patch as Partial<PosOrder>)
    if (patch.customer && patch.customer.id == null) { setShowOptionPicker(false); setCustomerOptionsList([]) }
    setShowCustomerDrop(true)
  }

// Delivery autocomplete
  useEffect(() => {
    const q = (active?.deliverySearch || '').toLowerCase().trim()
    if (!q) { setDeliverySuggestions([]); return }
    setDeliverySuggestions(
      deliveryContacts
        .filter(d =>
          d.name.toLowerCase().includes(q) ||
          (d.phone || '').includes(q) ||
          (d.area  || '').toLowerCase().includes(q)
        )
        .slice(0, LAYOUT.AUTOCOMPLETE_MAX_RESULTS)
    )
  }, [active?.deliverySearch, deliveryContacts])

  useEffect(() => {
    if (!isActive) {
      invalidateTrackedRequest(membershipRequestRef)
      setMembershipInfo(null)
      setMembershipError('')
      setMembershipLoading(false)
      return
    }

    const membershipNumber = String(active?.customer?.membership_number || '').trim()

    if (!membershipNumber) {
      invalidateTrackedRequest(membershipRequestRef)
      setMembershipInfo(null)
      setMembershipError('')
      setMembershipLoading(false)
      return
    }

    void loadMembershipInfo(membershipNumber, 'POS membership lookup')
  }, [active?.customer?.membership_number, isActive, loadMembershipInfo, syncChannel?.ts])

// Customer actions
  const selectCustomer = async (c: CustomerRecord) => {
    if (!isSelectableCustomerIdentity(c)) return
    const opts = await parseContactOptions(c.address)
    setCustomerSuggestions([])
    setShowCustomerDrop(false)
    if (opts.length > 1) {
      // Store base customer, then show option picker
      patchActive({
        customer: { id: c.id || null, name: c.name, phone: c.phone || '', address: '', email: c.email || '', membership_number: c.membership_number || '', _rawOptions: c.address || '', _baseCustomer: c },
        customerSearch: c.name,
        membershipDiscountUsd: '',
        membershipDiscountKhr: '',
        membershipRedeemUnits: '',
      })
      setCustomerOptionsList(opts)
      setShowOptionPicker(true)
    } else if (opts.length === 1) {
      // Single option: auto-apply it
      const o = opts[0]
      patchActive({
        customer: {
          id:      c.id || null,
          name:    o.name    || c.name,
          phone:   o.phone   || c.phone   || '',
          email:   o.email   || c.email   || '',
          membership_number: c.membership_number || '',
          address: o.address || '',
          _rawOptions: c.address || '',
          _optionLabel: o.label || '',
        },
        customerSearch: c.name,
        membershipDiscountUsd: '',
        membershipDiscountKhr: '',
        membershipRedeemUnits: '',
      })
      setShowOptionPicker(false)
    } else {
      // No options: use customer top-level data
      patchActive({
        customer: { id: c.id || null, name: c.name, phone: c.phone || '', email: c.email || '', membership_number: c.membership_number || '', address: '' },
        customerSearch: c.name,
        membershipDiscountUsd: '',
        membershipDiscountKhr: '',
        membershipRedeemUnits: '',
      })
      setShowOptionPicker(false)
    }
  }

  const applyCustomerOption = (opt: ContactOption) => {
    patchActive({
      customer: {
        ...active.customer,
        name:    opt.name    || active.customer.name,
        phone:   opt.phone   || active.customer.phone || '',
        email:   opt.email   || active.customer.email || '',
        address: opt.address || '',
        _optionLabel: opt.label || '',
      }
    })
    setShowOptionPicker(false)
    setCustomerOptionsList([])
  }
  const clearCustomer = () => patchActive({
    customer: { ...EMPTY_CUSTOMER },
    customerSearch: '',
    membershipDiscountUsd: '',
    membershipDiscountKhr: '',
    membershipRedeemUnits: '',
  })

  const submitNewCustomer = async (duplicateDecision: ContactDuplicateDecision | null = null) => {
    if (savingBlocked) return notify(savingBlockedText, 'error')
    if (!newCustomerForm.name.trim()) return notify(t('name_required'), 'error')
    if (newCustomerForm.gender === undefined) {
      setCustomerGenderRefused(true)
      document.getElementById('pos-quick-customer-gender')?.focus()
      return
    }
    if (savingCustomerRef.current) return
    savingCustomerRef.current = true
    setSavingCustomer(true)
    try {
      // P7-a: the typed fields become a real primary option row (the shape
      // the full customer form writes), not a bare address string.
      const customerPayload = {
        ...newCustomerForm,
        address: serializeContactOptions([createContactOption({
          label: 'Default',
          name: newCustomerForm.name.trim(),
          phone: newCustomerForm.phone.trim(),
          address: newCustomerForm.address.trim(),
        })]) || '',
        ...(duplicateDecision ? { duplicateDecision } : {}),
      }
      const created = await withLoaderTimeout(
        () => createPosCustomer(customerPayload),
        'Create POS customer',
        POS_CUSTOMER_CREATE_TIMEOUT_MS,
      )
      const createdCustomer = {
        ...newCustomerForm,
        ...created,
        id: created?.id || null,
        name: created?.name || newCustomerForm.name,
        membership_number: created?.membership_number || newCustomerForm.membership_number || '',
      }
      notify(t('customer_added'))
      setCustomers(prev => {
        if (!createdCustomer.id) return prev
        const exists = prev.some(customer => String(customer.id) === String(createdCustomer.id))
        return exists ? prev.map(customer => String(customer.id) === String(createdCustomer.id) ? { ...customer, ...createdCustomer } : customer) : [...prev, createdCustomer]
      })
      await selectCustomer(createdCustomer)
      if (duplicateDecision) resolveContactDuplicateSyncError(customerDuplicateCheck)
      setShowAddCustomer(false)
      setCustomerDuplicateCheck(null)
      setNewCustomerForm({ name: '', membership_number: '', phone: '', address: '' })
      resetQuickCustomerAddressPreset()
      // Re-read just the row that was created (server-side defaults, ids
      // and normalized fields), not the whole table.
      if (createdCustomer.id) {
        const [stored] = await loadPosCustomersByIds([createdCustomer.id]).catch(() => [])
        if (stored) {
          setCustomers(prev => prev.map(customer => (
            String(customer.id) === String(createdCustomer.id) ? { ...customer, ...stored } : customer
          )))
        }
      }
    } catch (e) {
      const duplicateCheck = readContactDuplicateDecisionError(e)
      if (duplicateCheck && duplicateCheck.matches.length === 0) { notify(t('phone_belongs_to_other_customer'), 'error'); return }
      if (duplicateCheck) { setCustomerDuplicateCheck(duplicateCheck); return }
      notify(getErrorMessage(e), 'error')
    } finally {
      savingCustomerRef.current = false
      setSavingCustomer(false)
    }
  }

  // The saved edit reaches the open order without touching its membership
  // discount: name, phone and email follow the profile; the address follows it
  // only when the customer has a single contact option, as selectCustomer does.
  const applyEditedCustomer = async (record: Record<string, unknown>) => {
    const options = await parseContactOptions(record.address)
    const only = options.length === 1 ? options[0] : null
    const stored = record as CustomerRecord
    setCustomers(prev => prev.map(customer => String(customer.id) === String(stored.id) ? { ...customer, ...stored } : customer))
    patchActive({
      customer: {
        ...active.customer,
        name: only?.name || stored.name,
        phone: only?.phone || stored.phone || '',
        email: only?.email || stored.email || '',
        address: options.length > 1 ? active.customer.address : (only?.address || ''),
        _rawOptions: stored.address || '',
      },
      customerSearch: stored.name,
    })
    await invalidatePosCustomerReads()
  }

  const handleAddCustomer = () => { void submitNewCustomer() }
  const handleCreateSeparateCustomer = () => {
    if (!customerDuplicateCheck) return
    const decision = createSeparateContactDecision(customerDuplicateCheck)
    if (decision) void submitNewCustomer(decision)
  }
  const handleUseExistingCustomer = async (match: ContactDuplicateMatch) => {
    if (savingCustomerRef.current) return
    savingCustomerRef.current = true
    setSavingCustomer(true)
    try {
      const [existing] = await loadPosCustomersByIds([match.id])
      if (!existing) throw new Error(t('contact_duplicate_existing_load_failed') || 'Could not load the existing record. Try again.')
      await selectCustomer(existing)
      resolveContactDuplicateSyncError(match)
      setShowAddCustomer(false)
      setCustomerDuplicateCheck(null)
      setNewCustomerForm({ name: '', membership_number: '', phone: '', address: '' })
      resetQuickCustomerAddressPreset()
    } catch (error) {
      notify(getErrorMessage(error), 'error')
    } finally {
      savingCustomerRef.current = false
      setSavingCustomer(false)
    }
  }

// Delivery actions
  const selectDelivery = (d: DeliveryContactRecord) => {
    patchActive({ selectedDelivery: d, deliverySearch: d.name })
    setDeliverySuggestions([])
    setShowDeliveryDrop(false)
  }
  const clearDelivery = () => patchActive({ selectedDelivery: null, deliverySearch: '', deliveryActualCostUsd: '' })

  const submitNewDelivery = async (duplicateDecision: ContactDuplicateDecision | null = null) => {
    if (savingBlocked) return notify(savingBlockedText, 'error')
    if (!newDeliveryForm.name.trim() && !newDeliveryForm.phone.trim()) {
      return notify(t('delivery_option_hint'), 'error')
    }
    if (savingDeliveryRef.current) return
    savingDeliveryRef.current = true
    setSavingDelivery(true)
    try {
      const resolvedDriverName = newDeliveryForm.name.trim() || `Driver ${newDeliveryForm.phone.trim()}`
      const payload = {
        ...newDeliveryForm,
        name: resolvedDriverName,
        // P7-a: same primary-option shape the full delivery form writes
        // (delivery options carry `area` instead of `address`).
        address: serializeContactOptions([createContactOption({
          label: 'Default',
          name: resolvedDriverName,
          phone: newDeliveryForm.phone.trim(),
          area: newDeliveryForm.area.trim(),
        })]) || '',
        ...(duplicateDecision ? { duplicateDecision } : {}),
      }
      const res = await withLoaderTimeout(
        () => createPosDeliveryContact(payload),
        'Create POS delivery contact',
        POS_DELIVERY_CREATE_TIMEOUT_MS,
      )
      notify(t('delivery_contact_added'))
      const created = { ...payload, id: res.id }
      setDeliveryContacts(prev => prev.some(contact => String(contact.id) === String(created.id)) ? prev : [...prev, created])
      selectDelivery(created)
      if (duplicateDecision) resolveContactDuplicateSyncError(deliveryDuplicateCheck)
      setShowAddDelivery(false)
      setDeliveryDuplicateCheck(null)
      setNewDeliveryForm({ name: '', phone: '', area: '' })
    } catch (e) {
      const duplicateCheck = readContactDuplicateDecisionError(e)
      if (duplicateCheck && duplicateCheck.matches.length === 0) { notify(t('phone_belongs_to_other_contact'), 'error'); return }
      if (duplicateCheck) { setDeliveryDuplicateCheck(duplicateCheck); return }
      notify(getErrorMessage(e), 'error')
    } finally {
      savingDeliveryRef.current = false
      setSavingDelivery(false)
    }
  }

  const handleAddDelivery = () => { void submitNewDelivery() }
  const handleCreateSeparateDelivery = () => {
    if (!deliveryDuplicateCheck) return
    const decision = createSeparateContactDecision(deliveryDuplicateCheck)
    if (decision) void submitNewDelivery(decision)
  }
  const handleUseExistingDelivery = async (match: ContactDuplicateMatch) => {
    if (savingDeliveryRef.current) return
    savingDeliveryRef.current = true
    setSavingDelivery(true)
    try {
      const [existing] = await loadPosDeliveryContactsByIds([match.id])
      if (!existing) throw new Error(t('contact_duplicate_existing_load_failed') || 'Could not load the existing record. Try again.')
      selectDelivery(existing)
      resolveContactDuplicateSyncError(match)
      setShowAddDelivery(false)
      setDeliveryDuplicateCheck(null)
      setNewDeliveryForm({ name: '', phone: '', area: '' })
    } catch (error) {
      notify(getErrorMessage(error), 'error')
    } finally {
      savingDeliveryRef.current = false
      setSavingDelivery(false)
    }
  }

// Product filter: comma-separated terms, AND/OR mode (same as Products page)
  // Built from `debouncedProductSearch` (350ms, the same value that drives
  // loadCatalogData's server fetch below), not a per-keystroke
  // `useDeferredValue` -- previously this re-narrowed the currently loaded
  // grid on every keystroke, so typing visibly shrank the product list one
  // character at a time before the server's actual match set landed
  // (reported as "search results render incrementally / one by one, should
  // only show once all results are in", same fix applied to Products.tsx's
  // equivalent). Tying both to the same debounced value means the grid now
  // updates once, atomically, per settled query.
  const searchTerms = useMemo(() => (searchTooShort ? [] : buildProductSearchTerms(debouncedProductSearch)), [debouncedProductSearch, searchTooShort])
  // Selected branch ids for the (possibly multi-select) branch filter.
  const branchFilterIds = useMemo(
    () => parseMultiValues(branchFilter).map((v) => parseInt(v, 10)).filter((n) => Number.isFinite(n)),
    [branchFilter],
  )
  // Single-branch context (adding to cart, "display stock for this branch") uses the
  // first selected branch even when several are selected for browsing/filtering.
  const primaryBranchFilterId = branchFilterIds.length ? branchFilterIds[0] : null
  const primaryBranchName = primaryBranchFilterId == null
    ? null
    : (branches.find((branch) => Number(branch?.id) === Number(primaryBranchFilterId))?.name || null)
  const posShift = useSharedShift(primaryBranchFilterId, user?.id, settings?.shift_scope_mode)

  useEffect(() => () => trackingOwner.current.cancel(), [])

  // Derived filter lists from products
  const posSuppliers = useMemo(
    () => buildProductSupplierOptions(productFilterMeta.suppliers),
    [productFilterMeta.suppliers],
  )
  const posBrands = useMemo(
    () => buildProductBrandOptions(productFilterMeta.brands, String(settings?.product_brand_options || '[]')),
    [productFilterMeta.brands, settings?.product_brand_options],
  )
  const posPaymentMethods = useMemo((): string[] => {
    const fallback = ['Cash', 'Card', 'ABA Bank', 'Wing', 'KHQR']
    try {
      const parsed = JSON.parse(asText(settings.pos_payment_methods || '[]')) as unknown
      if (!Array.isArray(parsed)) return fallback
      const retired = new Set(['pi pay', 'transfer'])
      const methods = parsed
        .map((method) => String(method || '').trim())
        .filter((method) => method && !retired.has(method.toLocaleLowerCase()))
      return methods.length ? methods : fallback
    } catch {
      return fallback
    }
  }, [settings.pos_payment_methods])

  const updatePaymentDetails = useCallback((updater: (details: PaymentDetail[]) => PaymentDetail[]) => {
    setOrders((previous) => previous.map((order) => {
      if (order.id !== resolvedActiveId || order.checkoutRequestId) return order
      const details = updater(order.paymentDetails)
      return {
        ...order,
        paymentDetails: details,
        paymentMethod: paymentMethodSummary(details),
        customPayment: false,
        paidUsd: String(details.reduce((sum, detail) => sum + (Number(detail.usd) || 0), 0) || ''),
        paidKhr: String(details.reduce((sum, detail) => sum + (Number(detail.khr) || 0), 0) || ''),
      }
    }))
  }, [resolvedActiveId])

  const updatePaymentDetail = useCallback((id: string, patch: Partial<PaymentDetail>) => {
    updatePaymentDetails((details) => details.map((detail) => detail.id === id ? { ...detail, ...patch } : detail))
  }, [updatePaymentDetails])

  const addPaymentDetail = useCallback(() => {
    updatePaymentDetails((details) => [
      ...details,
      { id: `payment-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, method: posPaymentMethods[0] || 'Cash', usd: '', khr: '' },
    ])
  }, [posPaymentMethods, updatePaymentDetails])

  const setExactPayment = useCallback((currency: 'usd' | 'khr', amount: number) => {
    updatePaymentDetails((details) => {
      const method = details[0]?.method || posPaymentMethods[0] || 'Cash'
      // A cash row takes the total DOWN to a whole 100៛ note, a bank row the whole-riel total (posExactRielTender).
      const khr = posExactRielTender(amount, isCashPaymentMethod(method, parsePaymentMethodKinds(settings.pos_payment_method_kinds)))
      return [{
        id: details[0]?.id || `payment-${Date.now()}`,
        method,
        usd: currency === 'usd' ? amount.toFixed(2) : '',
        khr: currency === 'khr' ? khr.toString() : '',
      }]
    })
  }, [posPaymentMethods, settings.pos_payment_method_kinds, updatePaymentDetails])
  const initialOptions = useMemo(
    () => aggregateInitialOptions(productFilterMeta.initials as Array<Record<string, unknown>>),
    [productFilterMeta.initials],
  )
  // Vertical AlphaIndexRail wiring (replaces the old horizontal A-Z bar --
  // see its removal below). Unlike Products.tsx/Inventory.tsx, POS's
  // product grid is server-paginated (50/page, see loadCatalogData's
  // `initial: initialFilter` param) rather than fully loaded and grouped
  // client-side, so tapping a letter here can't scroll to an
  // already-loaded section the way the other two pages do -- there's no
  // guarantee that letter's products are even on the currently-fetched
  // page. Instead it re-uses POS's own existing filter mechanism: tapping
  // (or drag-scrubbing to) a letter sets `initialFilter`, which
  // loadCatalogData already sends to the server exactly like the old
  // horizontal bar's buttons did. Tapping the currently-active letter
  // again clears back to 'all', matching the old bar's own toggle-off
  // behavior (see the removed buttons' onClick below).
  const visibleInitialLetters = useMemo(
    () => initialOptions.map((item) => String(item.key)),
    [initialOptions],
  )
  const jumpToInitial = useCallback((letter: string) => {
    setPersistedInitial(initialFilter === letter ? 'all' : letter)
  }, [initialFilter])

// Products that do not match every active filter are fully hidden
  const filteredProducts = useMemo(() => {
    return products.filter((p) => {
      // Search -- routed through matchesSearchTermGroups (searchMatch.ts)
      // for typo/joiner/word-order/diacritic tolerance instead of a plain
      // substring check, matching the same fix in Products.tsx's
      // filterProductsForPage. Corrected comment (the previous version
      // here claimed this was the only/live matching path with "no server
      // round-trip" -- traced the actual data flow and that's wrong):
      // `products` IS server-search-filtered -- loadCatalogData sends
      // `query: debouncedProductSearch` to /api/products/bootstrap or
      // /api/products/search (searchPosCatalogProducts), same as Products.tsx,
      // and now benefits from the backend's products_fts/products_fts_code
      // trigram matching same as that page. This client-side pass is the
      // same "instant feedback between debounce ticks" re-filter pattern as
      // Products.tsx's filterProductsForPage: `searchTerms` reacts to
      // `deferredSearch` (near-immediate) while the server re-fetch waits on
      // `debouncedProductSearch` (350ms), so typing narrows the *last
      // fetched page* right away instead of waiting on the next round-trip.
      // It can only ever narrow what the server already returned, never add
      // back a product the server didn't send for this page/query -- so it
      // must stay at least as permissive as the server's own match set, not
      // stricter (this is why it's substring/fuzzy on the same
      // name+sku+barcode haystack, matching the server's PRODUCT_SEARCH_COLUMNS,
      // rather than a narrower check). Narrowed from the old wider
      // brand/category/supplier/description/unit set per an explicit
      // request -- see PRODUCT_SEARCH_COLUMNS's own comment in
      // cloudflare/src/lib/searchMatch.ts for the full reasoning.
      if (searchTerms.length > 0 && !catalogRanked) {
        // tag_label (P4) joins the haystack: the whole point of the tag is
        // typing YOUR word for a product and finding it.
        const hay = [p.name, p.sku, p.barcode, p.tag_label]
        if (!matchesSearchTermGroups(hay, searchTerms, searchMode)) return false
      }

      // Category (one or more selected)
      if (!matchesMulti(categoryFilter, p.category)) return false

      // Brand (one or more selected, case-insensitive)
      if (!matchesMulti(brandFilter, p.brand)) return false

      // Supplier (one or more selected, case-insensitive)
      if (!matchesMulti(supplierFilter, p.supplier)) return false

      // Branch filter: narrow the displayed quantity to the selected
      // branch(es), but do NOT hide the product just because it has no
      // branch_stock ROW at all for that branch. A missing row (e.g. a
      // branch created after the catalog was already imported/seeded,
      // which never got backfilled to 0 for every existing product --
      // see branches.ts's POST '/' handler) is functionally identical to
      // an explicit qty=0 row, and zero-stock products are deliberately
      // kept visible elsewhere in this same filter (see the NOTE below).
      // Previously this returned false the moment NO branch_stock row
      // matched the selected branch(es), which could empty the ENTIRE
      // grid for a branch that had never been backfilled -- even though
      // the branch dropdown itself (populated from the separate branches
      // table) still looked populated and correct, which is exactly the
      // "select shows numbers correctly but no product found" report.
      let qty = Number(p.stock_quantity || 0)
      if (branchFilterIds.length) {
        const matches = (p.branch_stock || []).filter((b) => branchFilterIds.includes(Number(b.branch_id)))
        qty = matches.reduce((sum, b) => sum + Number(b.quantity || 0), 0)
      }

      // Explicit stock filter(s) -- OR'd together when more than one is selected.
      const stockStates = parseMultiValues(stockFilter)
      if (stockStates.length) {
        return stockStates.some((state) => {
          if (state === 'out')      return qty <= asNumber(p.out_of_stock_threshold)
          if (state === 'low')      return qty > asNumber(p.out_of_stock_threshold) && qty <= effectiveLowStockThreshold(lowStockConfig, p.low_stock_threshold)
          // In stock counts a low product too, as on the server; healthy is the part above the low line.
          if (state === 'in_stock') return qty > asNumber(p.out_of_stock_threshold)
          if (state === 'healthy')  return qty > asNumber(p.out_of_stock_threshold) && qty > effectiveLowStockThreshold(lowStockConfig, p.low_stock_threshold)
          return true
        })
      }

      // NOTE: this used to hide every zero-stock product during default
      // browsing ("sellable-first"), on the theory that a cashier scrolling
      // the grid shouldn't see things they can't sell. In practice that
      // silently empties the whole grid for any catalog where stock hasn't
      // been assigned yet (e.g. right after a CSV import that didn't carry
      // branch/quantity columns) -- the server-side counts (alphabet bar,
      // category/brand lists) aren't filtered by stock at all, so admins
      // saw non-zero counts everywhere but an empty cart-side grid, with no
      // way to tell why. Products and Inventory never hid zero-stock items
      // by default, so POS now matches them: zero-stock products stay
      // visible (cards already render an out-of-stock indicator), and the
      // explicit Stock filter above remains the way to narrow to
      // in-stock/low/out specifically.

      return true
    })
  }, [
    branchFilterIds,
    brandFilter,
    catalogRanked,
    categoryFilter,
    hasProductDiscoveryQuery,
    lowStockConfig,
    products,
    searchMode,
    searchTerms,
    stockFilter,
    supplierFilter,
  ])

  const hasPosFilterSelection = useMemo(() => (
    categoryFilter !== 'all'
    || brandFilter !== 'all'
    || branchFilter !== 'all'
    || stockFilter !== 'all'
    || groupFilter !== 'all'
    || supplierFilter !== 'all'
    || initialFilter !== 'all'
  ), [categoryFilter, brandFilter, branchFilter, stockFilter, groupFilter, supplierFilter, initialFilter])
  const hasActivePosFilters = Boolean(search.trim()) || hasPosFilterSelection

  const productsById = useMemo(() => buildProductsById(products) as unknown as Map<number, ProductRecord>, [products])
  const branchesById = useMemo(() => new Map((Array.isArray(branches) ? branches : []).map((branch) => [Number(branch?.id), branch])), [branches])

  const variantChildrenByParentId = useMemo(
    () => buildVariantChildrenByParentId(products) as unknown as Map<number, ProductRecord[]>,
    [products],
  )

  // Root cause of "Groups filter -> no matching product" even though matching
  // grouped items genuinely exist: groupState is already sent to the server
  // (loadCatalogData's productQuery.groupState) and /api/products/search
  // filters authoritatively against the *whole* active catalog (is_group,
  // parent_id, or a same-name row anywhere else in products -- see
  // buildSearchFilters in cloudflare/src/routes/products.ts). This client-side
  // pass used to re-check that same condition again using buildProductGroups
  // over `productsById`, which is only ever the current *page* of ~20 items
  // (applyCatalogProducts replaces `products` wholesale per page, it's not
  // cumulative). For explicit groups (is_group/parent_id flags) that's
  // harmless since those flags live on the row itself. But this catalog's
  // groups are mostly duplicate-name rows with neither flag set -- and any
  // additional filter (brand/category/branch/stock) can easily let one
  // sibling into the page's result set while excluding the other, or the two
  // siblings can simply land on different pages. Either way this recheck saw
  // a "group" of one, `hasMultipleItems` came back false, and a product the
  // server had already confirmed was grouped got filtered back out --
  // sometimes emptying the grid entirely. The server's answer is already
  // scoped correctly across the full catalog, so there is nothing left for
  // this pass to safely re-verify from a single page; card-building below
  // still needs buildVisibleProductCards to collapse same-name rows for
  // display, it just no longer re-filters by groupFilter afterward.
  // A "Keep both" ruling takes a pair out of the scan's one-product treatment, so the cards are rebuilt when the loaded rulings change.
  const twinDismissals = useTwinDismissals()
  const visibleProductCards = useMemo(() => (
    buildVisibleProductCards(filteredProducts, productsById, {
      preserveInputOrder: Boolean(debouncedProductSearch.trim()),
    }) as unknown as ProductRecord[]
  ), [debouncedProductSearch, filteredProducts, productsById, twinDismissals])

  useEffect(() => {
    setProductPage(1)
  }, [branchFilter, brandFilter, categoryFilter, groupFilter, initialFilter, search, searchMode, stockFilter, supplierFilter])

  const pagedProductCards = visibleProductCards

  // Typing, the camera and the scanner gun all end in changeSearch, so a scan is
  // kept across a reload (pos_search) exactly like typed text. A scan never adds
  // or picks anything: it fills the search and the list narrows.
  const changeSearch = useCallback((next: string) => {
    writePosStorage('session', 'pos_search', next)
    setSearch(next)
  }, [])
  const { scannedCode, markScanned } = useScannedQuery(search)
  const applyScan = useCallback((code: string) => {
    pendingScanRef.current = code
    markScanned(code)
    changeSearch(code)
  }, [changeSearch, markScanned])
  const posOverlayOpen = Boolean(detailProduct || imageLightbox || receiptQueue.length || showStatusPicker || showAddCustomer || showAddDelivery)
  useScannerWedge({
    enabled: isActive && !posOverlayOpen,
    searchRef,
    onScan: (code: string, origin: ScanOrigin) => {
      applyScan(code)
      if (origin === 'field') notify(t('scan_moved_to_search'), 'info')
    },
  })

  // The one card whose child row carries exactly the searched barcode (two rows
  // sharing it single out nothing). Ringed in the grid; for a scan it is also
  // scrolled to and, on desktop, focused so Enter is a deliberate confirm.
  const scanHitId = useMemo(
    () => findScanHit(visibleProductCards, (card) => card.__groupMeta?.rows ?? [card], debouncedProductSearch)?.group.id ?? null,
    [debouncedProductSearch, visibleProductCards],
  )
  useEffect(() => {
    const code = pendingScanRef.current
    if (!code || scanHitId === null || debouncedProductSearch !== code) return
    pendingScanRef.current = null
    const card = productScrollRef.current?.querySelector<HTMLElement>('[data-scan-hit="true"]')
    card?.scrollIntoView({ block: 'nearest' })
    if (isDesktopViewport) card?.focus({ preventScroll: true })
  }, [debouncedProductSearch, isDesktopViewport, scanHitId])
  // An empty list after a scan says why: no product has the barcode, or the filters hide it. The index (not the
  // filtered page) tells those apart; typed text never gets this (scannedCode is null for it). The index
  // generation is a dependency only: catalogHasBarcode reads module state that changes with it.
  const scanMiss = useMemo(() => classifyScanMiss({
    scannedCode,
    answered: !catalogRefreshing && catalogAnsweredKey === productSearchParamsKey && debouncedProductSearch === scannedCode,
    listEmpty: visibleProductCards.length === 0,
    filtersActive: hasPosFilterSelection,
    inCatalog: scannedCode && hasPosFilterSelection ? catalogHasBarcode(scannedCode) : null,
  }), [catalogAnsweredKey, catalogRefreshing, debouncedProductSearch, hasPosFilterSelection, productSearchParamsKey, scannedCode, searchIndexGeneration, visibleProductCards.length])

  const getVariantChoices = useCallback((product: ProductRecord) => {
    return getVariantChoicesForProduct(product, variantChildrenByParentId) as unknown as ProductRecord[]
  }, [variantChildrenByParentId])

  const hasVariantChoices = useCallback((product: ProductRecord) => getVariantChoices(product).length > 0, [getVariantChoices])


  const getBranchStockQty = useCallback((product: ProductRecord, branchId: string | number | null | undefined) => {
    const id = Number(branchId)
    if (!product || !Number.isFinite(id)) return 0
    const row = (product.branch_stock || []).find((entry) => Number(entry.branch_id) === id)
    return row ? Number(row.quantity || 0) : 0
  }, [])

  // Which branch a cart line books against -- resolveSaleBranch, so the
  // rule lives in one tested place rather than being re-stated here.
  //
  // The loop this replaces did not know the warehouse cannot sell. It won on
  // quantity (which is what a warehouse is for) and it won outright whenever
  // it was the deployment's default branch, so the line resolved to a branch
  // that does not sell and the cashier found out at checkout, as a 400.
  const pickBestBranchId = useCallback(
    (product: ProductRecord) => resolveSaleBranch(product as never, { defaultBranchId }).branchId,
    [defaultBranchId],
  )

  // Product cards use aggregate stock in the unfiltered catalogue. Once a
  // branch filter or cart assignment exists, quantity checks remain scoped to
  // that one branch.
  const getDisplayStock = useCallback((product: ProductRecord | undefined, cartItem: { branch_id?: string | number | null } | null = null) => {
    return resolvePosDisplayStock(product, primaryBranchFilterId, cartItem?.branch_id)
  }, [primaryBranchFilterId])

  const openProductCard = useCallback((product: ProductRecord, _options?: { groupProduct?: boolean; inStock?: boolean }) => {
    if (!product || !isActive || !authReady || !user || trackingScope !== trackingScopeRef.current) return
    trackingOwner.current.cancel()
    // Every tap opens the detail sheet: the sheet verifies the product's own lots and
    // prices, and a product with no lots is added from it in one more tap.
    setDetailProduct(product)
  }, [authReady, user, trackingScope, isActive])

  /** Open shared image lightbox from POS product cards/detail sheet. */
  const openImageLightbox = useCallback((product: ProductRecord, startIndex = 0) => {
    const nextLightbox = buildProductLightboxState(
      getProductGalleryImages(product),
      startIndex,
      product?.name || t('products'),
    ) as ImageLightboxState | null
    if (nextLightbox) setImageLightbox(nextLightbox)
  }, [t])

  // P4-4b: ProductCard is React.memo'd because the grid renders 20-50+ of
  // them per page and re-renders on every cart/keyboard change unrelated to
  // the catalogue. That memo only pays off if the `onOpen`/`onOpenImage`
  // props stay the SAME function reference across an unrelated re-render --
  // the `.map()` below used to build `(options) => openProductCard(p, options)`
  // fresh on every render (it closes over `p`), which would make every
  // card's shallow prop comparison fail every time. Cache one pair of
  // handlers per product id and only rebuild them when the row itself or
  // the underlying (already-stable) openProductCard/openImageLightbox
  // callbacks actually changed.
  const productCardHandlersRef = useRef(new Map<string | number, {
    p: ProductRecord
    openProductCard: typeof openProductCard
    openImageLightbox: typeof openImageLightbox
    onOpen: (options: { groupProduct: boolean; inStock: boolean }) => void
    onOpenImage: () => void
  }>())
  const getProductCardHandlers = useCallback((p: ProductRecord) => {
    const cache = productCardHandlersRef.current
    const cached = cache.get(p.id as string | number)
    if (cached && cached.p === p && cached.openProductCard === openProductCard && cached.openImageLightbox === openImageLightbox) {
      return cached
    }
    const next = {
      p,
      openProductCard,
      openImageLightbox,
      onOpen: (options: { groupProduct: boolean; inStock: boolean }) => openProductCard(p, options),
      onOpenImage: () => openImageLightbox(p, 0),
    }
    cache.set(p.id as string | number, next)
    return next
  }, [openProductCard, openImageLightbox])

  /** Stable across renders (only its deps -- primaryBranchFilterId via
   *  getDisplayStock -- change its identity), so it doesn't defeat
   *  ProductCard's memo the way a fresh `(row) => ...` per render would. */
  const getPosCardStock = useCallback((row: ProductCardProduct) => getDisplayStock(row as ProductRecord), [getDisplayStock])

  /** Primary image used by cards/sheets, with gallery-first fallback. */
  const getPrimaryProductImage = useCallback((product: ProductRecord) => {
    return getProductGalleryImages(product)[0] || product?.image_path || ''
  }, [])

// Cart mutations
  function addToCart(product: ProductRecord, priceMode = 'selling', batchSelection?: BatchSelection, branchIdOverride?: string | number | null, damagedSelection?: { damagedLotId: number; quantity: number; label: string }) {
    if (active.checkoutRequestId) return notify(t('money_checkout_recovery_required'), 'error')
    // An empty basket with no request is a new purchase. Existing persisted
    // legacy baskets are never silently repriced or stamped during hydration.
    const version = active.money_precision_version === 1 || active.cart.length === 0 ? 1 : 0
    if (version === 1) {
      try { moneyCapability.assertReady() } catch { moneyCapability.retry(); return notify(t('money_precision_unavailable'), 'error') }
      if (promotionReadVersion !== 1) { void loadCatalogData('POS pricing data', { forceMetadata: true }); return notify(t('money_precision_unavailable'), 'error') }
    }
    // An explicit branch from the detail sheet WINS. The sheet resolves its
    // own branch for the Branch step, the stock figure and the lot list, so
    // re-deriving a different one here (highest-stock, or the branch filter)
    // meant the line could be booked against a branch the cashier never saw
    // -- the "displayed stock doesn't match the option I chose" report, and
    // the cause of lots being attached to the wrong branch.
    const overrideBranchId = branchIdOverride == null || branchIdOverride === ''
      ? null
      : Number(branchIdOverride)
    // The last gate before a cart line exists. `primaryBranchFilterId` used
    // to be taken verbatim, so filtering the grid to the warehouse added
    // warehouse lines with nothing between them and a checkout 400; and a
    // product held ONLY at the warehouse -- the normal state of something
    // waiting to be transferred -- resolved there through the fallback.
    // Both come back blocked now, and the sheet is opened instead: it shows
    // the warehouse pill greyed WITH its quantity and says why, which is the
    // answer the cashier actually needs.
    const saleBranch = overrideBranchId != null && Number.isFinite(overrideBranchId)
      ? { branchId: overrideBranchId, blocked: false }
      : resolveSaleBranch(product as never, { activeBranchFilterId: primaryBranchFilterId, defaultBranchId })
    if (saleBranch.blocked) {
      notify(t('branch_not_sellable') || 'Sales can only be recorded at a selling branch.', 'error')
      setDetailProduct(product)
      return
    }
    const assignedBranchId = saleBranch.branchId
    const priceValues = resolveCartPriceValues(product, priceMode, exchangeRate, {
      usdToKhr: (value: unknown, rate: unknown) => CURRENCY.usdToKhr(Number(value || 0), Number(rate || 0)),
    }, promotionRules, version)
    // Batch-tracked products are capped by the picked lot's own remaining
    // stock, not the product's overall stock -- a different lot for the
    // same product/branch/price is a separate cart line (see
    // findMatchingCartLineIndex/posCore.ts), each with its own ceiling.
    const batchCeiling = damagedSelection
      ? Math.max(0, Math.floor(damagedSelection.quantity))
      : batchSelection ? Math.max(0, Math.floor(batchSelection.quantity)) : null
    // A damaged-source line merges only with the SAME damaged lot's line;
    // and a plain add never merges into a damaged line (the matcher knows
    // nothing about damaged lots, so both directions are guarded here).
    let existingIndex = damagedSelection
      ? active.cart.findIndex((item) => Number((item as CartLineRecord).damaged_lot_id) === damagedSelection.damagedLotId
          && Number(item.id) === Number(product?.id)
          && String(item.price_mode || 'selling') === priceValues.price_mode
          && Number(item.branch_id || 0) === Number(assignedBranchId || 0))
      : findMatchingCartLineIndex(active.cart, {
          productId: product?.id,
          priceMode: priceValues.price_mode,
          branchId: assignedBranchId,
          batchId: batchSelection?.batchId ?? null,
          unlottedStock: batchSelection?.unlottedStock === true,
        })
    if (!damagedSelection && existingIndex >= 0 && (active.cart[existingIndex] as CartLineRecord).damaged_lot_id) existingIndex = -1
    const existing = existingIndex >= 0 ? active.cart[existingIndex] : null
    let newCart: CartLineRecord[]
    if (existing) {
      const stock = batchCeiling != null ? batchCeiling : getDisplayStock(product, existing)
      if (existing.quantity >= stock) { notify(t('not_enough_stock'), 'error'); return }
      const existingLineId = getCartLineId(existing)
      newCart = active.cart.map((item) => (
        getCartLineId(item) === existingLineId
          ? { ...item, quantity: item.quantity + 1 }
          : item
      ))
    } else {
      const stock = batchCeiling != null ? batchCeiling : getDisplayStock(product, { branch_id: assignedBranchId })
      if (stock <= 0) { notify(t('not_enough_stock'), 'error'); return }
      newCart = [...active.cart, {
        ...product,
        cart_line_id: `${Number(product.id)}:${priceValues.price_mode}:${Number(assignedBranchId || 0)}:${batchSelection?.batchId || (batchSelection?.unlottedStock ? 'unlotted' : 0)}:D${damagedSelection?.damagedLotId || 0}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
        quantity: 1,
        ...priceValues,
        branch_id: assignedBranchId || null,
        ...(batchSelection?.batchId ? {
          batch_id: batchSelection.batchId,
          batch_label: batchSelection.batchLabel,
          batch_expiry_date: batchSelection.batchExpiryDate,
          batch_available_quantity: batchCeiling ?? 0,
        } : {}),
        ...(batchSelection?.unlottedStock ? {
          unlotted_stock: true,
          unlotted_available_quantity: batchCeiling ?? 0,
        } : {}),
        ...(damagedSelection ? {
          damaged_lot_id: damagedSelection.damagedLotId,
          damaged_lot_label: damagedSelection.label,
          damaged_available_quantity: batchCeiling ?? 0,
        } : {}),
      } as CartLineRecord]
    }
    // Said only when the line went in and it really adds nothing.
    if (addsNothingForWantOfDollars(product, priceValues.applied_price_usd)) notify(t('pos_no_usd_price'), 'warning')
    patchActive({ cart: newCart, money_precision_version: version, ...(active.cart.length > 0 ? {} : { earlierReceipt: undefined, goneCustomer: undefined, discountRequest: undefined }), saleRequestId: (active.cart.length > 0 && active.saleRequestId) || newSaleRequestId() })
    // Clear + refocus the search only on desktop -- both exist for the
    // barcode-scanner workflow (scan -> item added -> search cleared ->
    // ready for the next scan without touching the keyboard). On mobile
    // there's no scanner: wiping the search on every product tap threw
    // away the result list a cashier was still adding from (tap one of
    // three matching serums -> list gone -> retype), and refocusing pops
    // the on-screen keyboard on every tap (the "keyboard shows up every
    // time I tap a product" report). Gated on the same `isDesktopViewport`
    // media-query flag already used elsewhere in this file.
    if (isDesktopViewport) {
      removePosStorage('session', 'pos_search')
      setSearch('')
      searchRef.current?.focus()
    }
  }

  // Why the last typed quantity was not taken: the word to say, 'said' when the page has said it, '' when it was taken.
  const quantityRefusedRef = useRef('')
  const updateQty = (cartLineId: string | number, qty: number) => {
    if (qty <= 0) { patchActive({ cart: active.cart.filter((item) => getCartLineId(item) !== cartLineId) }); return }
    const cartItem = active.cart.find((item) => getCartLineId(item) === cartLineId)
    const product = productsById.get(Number(cartItem?.id))
    // A batch-tracked line is capped by the lot's own remaining stock
    // (captured on the line when it was added -- see addToCart), not the
    // product's overall stock across every lot.
    const stockCeiling = cartItem?.damaged_lot_id
      ? (cartItem.damaged_available_quantity ?? 0)
      : cartItem?.batch_id ? (cartItem.batch_available_quantity ?? 0) : cartItem?.unlotted_stock ? (cartItem.unlotted_available_quantity ?? 0) : getDisplayStock(product, cartItem)
    if (qty > stockCeiling) { quantityRefusedRef.current = 'said'; notify(t('not_enough_stock'), 'error'); return }
    patchActive({ cart: active.cart.map((item) => getCartLineId(item) === cartLineId ? { ...item, quantity: qty } : item) })
  }

  // On a tablet a touched button does not leave the box being typed in, and a line that goes away with its order or page takes the half-typed number along.
  // So every press first takes what is typed in a line, drawn before the button does its work, as it goes with a mouse.
  // A press that ended a refused number does nothing else in that line: it would count from the old number, and at 1 the minus takes the product off the order.
  useEffect(() => {
    if (!isActive) return
    let line: Element | null = null
    const startPress = () => {
      line = document.activeElement?.closest('[data-pos-line]') ?? null
      quantityRefusedRef.current = ''
    }
    const takeTypedLine = (event: MouseEvent) => {
      const typing = document.activeElement, target = event.target as Node
      // Complete takes it itself: it has to know whether the number was refused.
      if (completeSaleRef.current?.contains(target)) return
      if (typing instanceof HTMLInputElement && typing !== target && typing.closest('[data-pos-line]')) {
        startPress()
        flushSync(() => typing.blur())
      } else if (!event.detail) return // Pressed without a pointer: the box was left before this press.
      const refused = quantityRefusedRef.current
      quantityRefusedRef.current = ''
      if (!refused || !line?.contains(target)) return
      event.preventDefault()
      event.stopPropagation()
      if (refused !== 'said') notify(t(refused), 'error')
    }
    // A mouse leaves the box between these two.
    document.addEventListener('pointerdown', startPress, true)
    document.addEventListener('click', takeTypedLine, true)
    return () => {
      document.removeEventListener('pointerdown', startPress, true)
      document.removeEventListener('click', takeTypedLine, true)
    }
  }, [isActive, notify, t])

  // G1: "buy >= X save Y" rules depend on the line's QUANTITY, so every
  // cart change re-evaluates 'promotion'-mode lines through the shared
  // kernel (repricePromotionCartLines is pure and returns changed=false
  // when prices already agree, so this settles immediately).
  const repricePromotions = (): boolean => {
    if (active.checkoutRequestId) return false
    if (moneyVersion === 1 && promotionReadVersion !== 1) return false
    const { cart, changed } = repricePromotionCartLines(active.cart, promotionRules, exchangeRate, moneyVersion)
    if (changed) patchActive({ cart: cart as CartLineRecord[] })
    return changed
  }
  useEffect(() => {
    repricePromotions()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active.cart, promotionRules, exchangeRate, moneyVersion, promotionReadVersion])

  // "Wholesale only > N" (the automation migration 0093 deferred). Same shape
  // and same reasoning as the promotion pass above: the decision depends on a
  // line's QUANTITY, so it has to be re-evaluated on every cart change rather
  // than only at add-to-cart time -- otherwise typing a bigger quantity into
  // an existing line would never reach the threshold. applyWholesaleAutoPricing
  // is pure and reports changed=false once the cart agrees with the rule, so
  // this settles in one pass and cannot loop. It only moves lines it is
  // allowed to move (plain 'selling', no manual price edit) and only reverses
  // its own work, so it never fights the promotion pass or the cashier.
  const repriceWholesale = (): boolean => {
    if (active.checkoutRequestId) return false
    const { cart, changed } = applyWholesaleAutoPricing(active.cart, wholesaleAutoRule, exchangeRate, {}, moneyVersion)
    if (changed) patchActive({ cart: cart as CartLineRecord[] })
    return changed
  }
  useEffect(() => {
    repriceWholesale()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active.cart, wholesaleAutoRule, exchangeRate])

  // The pack sentence for a discount refusal (code from posCore / the Worker), naming the cart
  // line it is about when the pricing pool says which one; anything else is the generic notice.
  const pricingRefusalText = (error: unknown): string => {
    const text = saleSubmitRefusalText(error, t)
    if (!text) return t('money_precision_unavailable')
    const lineKey = (error as { lineKey?: string | null } | null)?.lineKey
    const line = lineKey ? active.cart.find((item) => getCartLineId(item) === lineKey) : null
    return line?.name ? `${line.name}: ${text}` : text
  }

  const updatePrice = (cartLineId: string | number, field: 'usd' | 'khr', rawValue: string) => {
    if (moneyVersion === 1) {
      try { if (!rawValue.trim()) throw new Error('invalid_money_input'); parsePosInternalAmount(rawValue) }
      catch { notify(t('money_precision_unavailable'), 'error'); return }
    }
    const num = moneyVersion === 1 ? Number(rawValue || 0) : normalizePriceValue(rawValue, 0)
    if (!Number.isFinite(num) || num < 0) return
    let refusal: unknown = null
    const nextCart = active.cart.map((item) => {
        if (getCartLineId(item) !== cartLineId) return item
        // Z2 (user, Aug 29): the price input is the line's SELLING/base price
        // and editing it SETS that base -- any manual discount stays a
        // SEPARATE reduction, re-applied against the new base, so the line
        // total is (base × qty) − discount and the input never shows the
        // discounted price. (Previously typing a price silently CREATED a
        // fixed discount == base − typed, which is exactly what conflated the
        // price field with the discount.)
        const sellingInputUsd = moneyVersion === 1 ? field === 'usd' ? sellingPriceCeilCent(rawValue || 0) : sellingPriceDivideCeilCent(rawValue || 0, exchangeRate)
          : field === 'usd' ? num : normalizePriceValue(CURRENCY.khrToUsd(num, exchangeRate), 0)
        const newBaseUsd = moneyVersion === 1 ? sellingPriceCeilCent(sellingInputUsd) : sellingInputUsd
        const newBaseKhr = moneyVersion === 1 ? multiplyMoney4(newBaseUsd, exchangeRate) : field === 'khr' ? num : normalizePriceValue(CURRENCY.usdToKhr(num, exchangeRate), 0)
        // A price that drops under the line's standing fixed discount is refused, not clamped.
        let result: ReturnType<typeof applyManualDiscount>
        try { result = applyManualDiscount(newBaseUsd, newBaseKhr, exchangeRate, item.manual_discount_type || null, item.manual_discount_value || 0, moneyVersion) }
        catch (error) { refusal = error; return item }
        return {
          ...item,
          ...(moneyVersion === 1 ? { selling_price_input_usd: sellingInputUsd, price_mode: 'selling', ...(item.price_mode === 'wholesale' && !item.display_price_mode ? { display_price_mode: 'wholesale' as const } : {}), wholesale_auto_optout: true, product_discount_usd: 0, product_discount_khr: 0, product_discount_label: '' } : {}),
          base_price_usd: newBaseUsd,
          base_price_khr: newBaseKhr,
          applied_price_usd: result.applied_price_usd,
          applied_price_khr: result.applied_price_khr,
          manual_discount_type: item.manual_discount_type || null,
          manual_discount_value: result.manual_discount_value,
          manual_discount_usd: result.manual_discount_usd,
          manual_discount_khr: result.manual_discount_khr,
        }
    })
    if (refusal) { notify(pricingRefusalText(refusal), 'error'); return }
    patchActive({ cart: nextCart })
  }

  // Per-item manual discount editor (Tier 2 #1): applies a % or fixed-USD
  // discount against the line's base (selling/special/promotion) price,
  // independent of any product-level promotion already in product_discount_*.
  // Recomputes applied_price_usd/khr so totals, checkout payload, and the
  // receipt all stay in sync with a single source of truth.
  //
  // Root cause of "manual per-item discount not working": CartItem's %/$
  // toggle buttons activate a mode by calling this with rawValue '0' (there's
  // nothing typed yet), but applyManualDiscount treats *any* value <= 0 as
  // "no discount" and reports manual_discount_type back as null -- this used
  // to trust that collapsed type verbatim, so the instant a cashier clicked
  // % or $ to start entering a discount, the line's manual_discount_type
  // snapped straight back to null. CartItem's amount input is
  // disabled={!item.manual_discount_type}, so the field re-disabled itself
  // on the same click that was supposed to enable it -- the toggle looked
  // like it did nothing. The type the cashier just picked (the `type`
  // parameter here) is kept as-is below instead of trusting the zero-value
  // result; applyManualDiscount's *amounts* (0 until a real value is typed)
  // are still used as-is, so a 0-value selection now correctly reads as
  // "percent/fixed mode selected, no discount amount yet" rather than "no
  // discount type at all". Passing type: null (the Clear button) still
  // clears it, since `type` itself is null in that call.
  const updateDiscount = (cartLineId: string | number, type: ManualDiscountType | null, rawValue: string) => {
    let value: number
    try {
      if (moneyVersion === 1) parsePosInternalAmount(rawValue)
      value = moneyVersion === 1 ? type === 'percent' ? Number(rawValue || 0) : roundMoney4(rawValue.trim() || '0') : normalizePriceValue(rawValue, 0)
    } catch { notify(t('money_precision_unavailable'), 'error'); return }
    if (!Number.isFinite(value) || value < 0) return
    let refusal: unknown = null
    const nextCart = active.cart.map((item) => {
        if (getCartLineId(item) !== cartLineId) return item
        const money = moneyVersion === 1 ? (value: unknown) => roundMoney4(Number(value ?? 0)) : normalizePriceValue
        const baseUsd = money(item.base_price_usd ?? item.applied_price_usd)
        const suppliedBaseKhr = money(item.base_price_khr ?? item.applied_price_khr)
        const baseKhr = baseUsd > 0 && exchangeRate > 0
          ? moneyVersion === 1 ? multiplyMoney4(baseUsd, exchangeRate) : normalizePriceValue(baseUsd * exchangeRate, 0)
          : suppliedBaseKhr
        // A fixed discount larger than the price is refused with a prompt, never clamped to a $0 line.
        let result: ReturnType<typeof applyManualDiscount>
        try { result = applyManualDiscount(baseUsd, baseKhr, exchangeRate, type, value, moneyVersion) }
        catch (error) { refusal = error; return item }
        return {
          ...item,
          // Preserve the resolved canonical base alongside the applied price.
          // This matters when a cart line came from an older cached payload
          // whose KHR base was empty or based on a prior exchange rate.
          base_price_usd: baseUsd,
          base_price_khr: baseKhr,
          applied_price_usd: result.applied_price_usd,
          applied_price_khr: result.applied_price_khr,
          manual_discount_type: type,
          manual_discount_value: result.manual_discount_value,
          manual_discount_usd: result.manual_discount_usd,
          manual_discount_khr: result.manual_discount_khr,
        }
    })
    if (refusal) { notify(pricingRefusalText(refusal), 'error'); return }
    patchActive({ cart: nextCart })
  }

  // The wholesale tier chip in the cart is a MARKER toggle (user): it flips
  // only whether this line is recorded/printed as that tier, never the price.
  // Default on (the line was added at that tier); deselecting drops it to
  // plain 'selling' while keeping applied/base price exactly, so the number
  // stays put and the receipt simply stops printing the tag (the receipt
  // derives the tag from the persisted price_mode). Cart line identity is the
  // stored cart_line_id, so flipping price_mode never re-keys or merges the
  // line. (The VIP chip that used to share this handler is gone -- the
  // 2026-09-04 ruling left exactly one tier, so there is no "other tier" to
  // move the value to any more.)
  //
  // wholesale_auto_optout is what stops this fighting the "wholesale only > N"
  // automation. Without it, deselecting the chip on a line the automation had
  // upgraded would drop the line to 'selling', the effect would immediately
  // see quantity-still-over-threshold and upgrade it straight back, and the
  // cashier's tap would look broken. The stamp says "a human has ruled on
  // this line" and the automation leaves it alone from then on.
  const toggleTierTag = (cartLineId: string | number) => {
    patchActive({
      cart: active.cart.map((item) => {
        if (getCartLineId(item) !== cartLineId) return item
        const nextMode = String(item.display_price_mode ?? item.price_mode ?? 'selling') === 'wholesale' ? 'selling' : 'wholesale'
        if (moneyVersion === 1) return { ...item, display_price_mode: nextMode, wholesale_auto: false, wholesale_auto_optout: true }
        return { ...item, price_mode: nextMode, wholesale_auto: false, wholesale_auto_optout: true }
      }),
    })
  }

  const updateItemBranch = async (cartLineId: string | number, branchId: string) => {
    const nextBranchId = branchId ? parseInt(branchId, 10) : null
    const item = active.cart.find((entry) => getCartLineId(entry) === cartLineId)
    const product = productsById.get(Number(item?.id))
    if (!item || !product) return
    const targetBranch = nextBranchId == null ? null : branchesById.get(nextBranchId)
    if (!targetBranch || !branchCanSellNow(targetBranch)) {
      notify(t('branch_not_sellable') || 'Sales can only be recorded at a selling branch.', 'error')
      return
    }
    const targetBranchId = Number(targetBranch.id)
    // Must check the TARGET branch's own stock directly via
    // getBranchStockQty, not through getDisplayStock -- getDisplayStock
    // gives first priority to the active branch filter (primaryBranchFilterId)
    // over any explicit cartItem.branch_id (see its docstring above), so
    // whenever a branch filter was active it kept reporting the filtered
    // branch's stock regardless of which branch this switch was actually
    // targeting. That let a line be moved to a zero-stock branch as long
    // as the originally-selected/filtered branch still had stock. Bypass
    // that fallback chain entirely for this check.
    const available = getBranchStockQty(product, targetBranchId)
    if (item.quantity > available) {
      const branchName = branchesById.get(Number(nextBranchId))?.name || t('selected_branch') || 'selected branch'
      notify(`${t('not_enough_stock') || 'Not enough stock'} (${branchName})`, 'error')
      return
    }

    const originalBranchId = item.branch_id == null ? null : Number(item.branch_id)
    if (originalBranchId === targetBranchId) return

    // A selected received-date lot belongs to one product+branch identity.
    // Never carry it blindly to another branch. Re-read the target branch's
    // available lots and keep this exact lot only when it exists there and
    // still covers the current quantity. A miss or failed lookup leaves the
    // line unchanged so checkout can never receive stale batch metadata.
    if (item.batch_id) {
      const requestKey = String(cartLineId)
      const requestId = (branchBatchValidationRef.current.get(requestKey) || 0) + 1
      branchBatchValidationRef.current.set(requestKey, requestId)
      try {
        const response = await getProductBatches(Number(product.id), targetBranchId, true)
        if (branchBatchValidationRef.current.get(requestKey) !== requestId) return
        const currentOrder = ordersRef.current.find((order) => order.id === resolvedActiveId)
        const currentItem = currentOrder?.cart.find((entry) => getCartLineId(entry) === cartLineId)
        if (!currentItem
          || Number(currentItem.batch_id || 0) !== Number(item.batch_id)
          || (currentItem.branch_id == null ? null : Number(currentItem.branch_id)) !== originalBranchId) return
        const targetBatch = response.batches.find((batch) => Number(batch.id) === Number(currentItem.batch_id))
        if (!targetBatch || Number(targetBatch.quantity || 0) < currentItem.quantity) {
          notify(t('no_batches_for_branch') || 'No received dates for this branch', 'error')
          return
        }
        setOrders((previous) => previous.map((order) => order.id !== resolvedActiveId ? order : {
          ...order,
          cart: order.cart.map((entry) => getCartLineId(entry) !== cartLineId ? entry : {
            ...entry,
            branch_id: targetBranchId,
            batch_id: targetBatch.id,
            batch_expiry_date: targetBatch.expiry_date ?? null,
            batch_available_quantity: Number(targetBatch.quantity || 0),
          }),
        }))
      } catch (error) {
        if (branchBatchValidationRef.current.get(requestKey) === requestId) notify(getErrorMessage(error), 'error')
      }
      return
    }

    // A plain line has no batch identity to carry. Clear every optional batch
    // display/cap field while switching so legacy drafts with partial stale
    // metadata cannot leak a previous branch's received date into checkout.
    patchActive({
      cart: active.cart.map((entry) => getCartLineId(entry) === cartLineId
        ? { ...entry, branch_id: targetBranchId, batch_id: null, batch_label: null, batch_expiry_date: null, batch_available_quantity: undefined, unlotted_stock: undefined, unlotted_available_quantity: undefined }
        : entry),
    })
  }

// Totals derived from the active order
  const pendingPreview = useMemo(() => {
    if (!active.checkoutRequestId || moneyVersion !== 1) return null
    try { return frozenPosPreview(active.checkoutPayload || {}) } catch { return null }
  }, [active.checkoutRequestId, active.checkoutPayload, moneyVersion])
  const pricedCart = useMemo(() => {
    if (moneyVersion !== 1) return { quotes: null, error: null }
    if (active.checkoutRequestId) return { quotes: null, error: null }
    if (promotionReadVersion !== 1) return { quotes: null, error: new Error('money_precision_unavailable') }
    try { return { quotes: quoteSaleCartLines(active.cart, promotionRules, exchangeRate), error: null } }
    catch (error) { return { quotes: null, error } }
  }, [active.cart, active.checkoutRequestId, promotionRules, exchangeRate, moneyVersion, promotionReadVersion])
  const v1Basket = useMemo(() => {
    if (moneyVersion !== 1) return { totals: null, error: null }
    try {
      if (active.checkoutRequestId) {
        if (!pendingPreview) throw new SaleCheckoutRecoveryRequiredError()
        return { totals: pendingPreview.totals, error: null }
      }
      if (pricedCart.error || !pricedCart.quotes) throw pricedCart.error ?? new Error('money_precision_unavailable')
      return { totals: posV1BasketTotals({ lines: [...pricedCart.quotes.values()], exchangeRate,
        discountType: active.discountType, discountPercent: active.discountPercent, discountUsd: active.discountUsd, discountKhr: active.discountKhr,
        membershipUsd: active.membershipDiscountUsd, membershipKhr: active.membershipDiscountKhr,
        taxPercent: taxRate > 0 ? settings.tax_rate : 0, feeUsd: active.deliveryFeeUsd,
        customerPaysFee: active.isDelivery && active.deliveryFeePaidBy === DELIVERY_FEE_PAYER.CUSTOMER }), error: null }
    } catch (error) { return { totals: null, error } }
  }, [active.checkoutRequestId, pendingPreview, active.discountType, active.discountPercent, active.discountUsd, active.discountKhr, active.membershipDiscountUsd, active.membershipDiscountKhr, active.deliveryFeeUsd, active.isDelivery, active.deliveryFeePaidBy, pricedCart, moneyVersion, exchangeRate, taxRate, settings.tax_rate])
  const cartTotals = useMemo(() => {
    let subtotalUsd = 0
    let subtotalKhr = 0
    const branchIds = new Set<number>()

    for (const item of active.cart) {
      subtotalUsd += item.applied_price_usd * item.quantity
      subtotalKhr += item.applied_price_khr * item.quantity

      const branchId = Number(item.branch_id)
      if (branchId) branchIds.add(branchId)
    }

    return {
      subtotalUsd: moneyVersion === 1 ? v1Basket.totals?.subtotalUsd ?? 0 : subtotalUsd,
      subtotalKhr: moneyVersion === 1 ? v1Basket.totals?.subtotalKhr ?? 0 : subtotalKhr,
      branchIds: Array.from(branchIds),
    }
  }, [active.cart, moneyVersion, v1Basket])

  const subtotalUsd = cartTotals.subtotalUsd
  const subtotalKhr = cartTotals.subtotalKhr

  // Overall/store discount (Tier 2 #2): supports a straight fixed USD/KHR
  // amount (as before) or a percent-of-subtotal amount -- previously only
  // the fixed field existed, so there was no way to key in e.g. "10% off"
  // without doing the math by hand. Percent mode is derived off the cart
  // subtotal so it stays correct as items are added/removed.
  const discountPercentValue = Math.min(100, Math.max(0, parseFloat(active.discountPercent) || 0))
  const discUsd = moneyVersion === 1 ? v1Basket.totals?.discUsd ?? 0 : active.discountType === 'percent'
    ? normalizePriceValue(subtotalUsd * (discountPercentValue / 100), 0) : parseFloat(active.discountUsd) || 0
  // KHR amounts are whole riel end to end (Part-77, money audit): the tax
  // and change multiplications below used to hand fractional riel to the
  // checkout payload and the printed receipt. usdToKhr already rounds; the
  // operator-typed KHR fields are rounded here too so a stray decimal never
  // rides through.
  const discKhr = moneyVersion === 1 ? v1Basket.totals?.discKhr ?? 0 : active.discountType === 'percent'
    ? normalizePriceValue(subtotalKhr * (discountPercentValue / 100), 0)
    : Math.round(parseFloat(active.discountKhr) || CURRENCY.usdToKhr(discUsd, exchangeRate))
  const discountLines = useMemo(() => cartDiscountLines(active.cart, pricedCart.quotes, getCartLineId), [active.cart, pricedCart.quotes])
  const discountApproval = useDiscountApproval({
    orders, order: active, lines: discountLines, quotes: pricedCart.quotes, keyOf: getCartLineId, customerId: isSelectableCustomerIdentity(active.customer) ? active.customer.id || null : null,
    saleDiscountUsd: discUsd, setting: settings.pos_discount_admin_percent, branchId: cartTotals.branchIds.length === 1 ? cartTotals.branchIds[0] : null, exchangeRate, isAdmin: isAdminControlUser(user),
    patchOrder: (id, patch) => setOrders((previous) => previous.map((order) => order.id === id ? { ...order, ...patch } : order)), updatePrices: (id) => updateOrderPrices(id), rereadLimit: () => { void loadSettings({ force: true }).catch(() => {}) }, askForPassword, notify, fmtUSD, t,
    setPrice: (lineKey, usd) => lineKey === null ? handleDiscountUsd(usd === null ? '' : String(usd)) : patchActive({ cart: cartAtPrice(active.cart, lineKey, usd, promotionRules, exchangeRate) }),
  })
  const membershipDiscUsd = moneyVersion === 1 ? v1Basket.totals?.membershipDiscUsd ?? 0 : parseFloat(active.membershipDiscountUsd) || 0
  const membershipDiscKhr = moneyVersion === 1 ? v1Basket.totals?.membershipDiscKhr ?? 0 : Math.round(parseFloat(active.membershipDiscountKhr) || CURRENCY.usdToKhr(membershipDiscUsd, exchangeRate))
  const membershipRedeemUnits = Math.max(0, parseInt(active.membershipRedeemUnits || '0', 10) || 0)
  // ONE rule, ONE implementation. This used to be `balance / redeemPointsStep`
  // computed here, which is the same arithmetic the Worker does -- and that is
  // exactly the problem: when membership points are switched off the Worker
  // reports redeemableUnits = 0 while the balance itself stays truthful (the
  // switch is forward-only and erases nothing), so a till doing its own
  // division would go on offering redemptions the shop has turned off. The
  // local division survives only as a fallback for a Worker old enough not to
  // send the field.
  const serverRedeemableUnits = Number(membershipInfo?.points?.redeemableUnits)
  const maxMembershipUnits = Number.isFinite(serverRedeemableUnits)
    ? Math.max(0, Math.floor(serverRedeemableUnits))
    : Math.max(0, Math.floor((membershipInfo?.points?.balance || 0) / redeemPointsStep))

  const afterDiscUsd = Math.max(0, moneyVersion === 1 ? v1Basket.totals?.afterDiscUsd ?? 0 : subtotalUsd - discUsd - membershipDiscUsd)
  const afterDiscKhr = Math.max(0, subtotalKhr - discKhr - membershipDiscKhr)

  const taxUsd       = moneyVersion === 1 ? v1Basket.totals?.taxUsd ?? 0 : afterDiscUsd * taxRate
  const taxKhr       = moneyVersion === 1 ? v1Basket.totals?.taxKhr ?? 0 : Math.round(afterDiscKhr * taxRate)

  const feeUsd       = moneyVersion === 1 ? v1Basket.totals?.feeUsd ?? 0 : parseFloat(active.deliveryFeeUsd) || 0
  const feeKhr       = moneyVersion === 1 ? v1Basket.totals?.feeKhr ?? 0 : CURRENCY.usdToKhr(feeUsd, exchangeRate)

  // Delivery fee is only added to the customer's bill when THEY are the payer
  const customerFeeUsd = active.isDelivery && active.deliveryFeePaidBy === DELIVERY_FEE_PAYER.CUSTOMER ? feeUsd : 0
  const customerFeeKhr = active.isDelivery && active.deliveryFeePaidBy === DELIVERY_FEE_PAYER.CUSTOMER ? feeKhr : 0

  const calculatedTotalUsd = moneyVersion === 1 ? v1Basket.totals?.calculatedTotalUsd ?? 0 : afterDiscUsd + taxUsd + customerFeeUsd
  const basketRounding = moneyVersion === 1 ? v1Basket.totals?.rounding ?? null : null
  const totalUsd     = basketRounding?.payableTotal2 ?? calculatedTotalUsd
  const totalKhr     = moneyVersion === 1 ? v1Basket.totals?.totalKhr ?? 0 : Math.round(afterDiscKhr + taxKhr + customerFeeKhr)
  // The promotion and wholesale prices follow a typed quantity one drawing later, so Exact waits until neither changes a price any more, and pays the total
  // of that drawing.
  const [exactDue, setExactDue] = useState<'usd' | 'khr' | null>(null)
  useEffect(() => {
    if (!exactDue || repricePromotions() || repriceWholesale()) return
    setExactDue(null)
    setExactPayment(exactDue, exactDue === 'usd' ? totalUsd : totalKhr)
  })

  // An order waiting for its answer shows the payment that was sent, which is the one that will be recorded.
  const sentPayment = active.checkoutRequestId ? sentPaymentRows(active.checkoutPayload) : null
  const activePaymentDetails = sentPayment ?? (active.paymentDetails.length
    ? active.paymentDetails
    : [{ id: 'legacy-payment', method: active.paymentMethod || 'Cash', usd: active.paidUsd, khr: active.paidKhr }])
  // Riel paid in cash is whole 100៛ notes (owner, 27 Oct 2026); POST /sales refuses the rest (riel_cash_not_hundreds).
  const posMethodKinds = parsePaymentMethodKinds(settings.pos_payment_method_kinds)
  const rielCashInvalidIds = new Set(posRielCashRowIds(activePaymentDetails, posMethodKinds))
  // R40: cash needs an open shift. The Worker is the judge; this shows the reason before Complete and keeps the cart (no request id is minted). A frozen checkout is never blocked here: its retry may be a sale that already committed (the Worker answers duplicate).
  const posCashGate = active.checkoutRequestId ? { kind: 'pass' as const } : posCashShiftGate(posShift.state, primaryBranchFilterId, cartTotals.branchIds.length === 1 ? cartTotals.branchIds[0] : null,
    activePaymentDetails.map(detail => ({ method: detail.method, amount_usd: parseFloat(detail.usd) || 0, amount_khr: parseFloat(detail.khr) || 0 })), posMethodKinds)
  const newNativeTender = (() => {
    if (moneyVersion !== 1) return null
    try { return posV1Tender(activePaymentDetails) } catch { return null }
  })()
  const paidUsdNum   = moneyVersion === 1 ? newNativeTender?.paidUsd ?? 0 : activePaymentDetails.reduce((sum, detail) => sum + (parseFloat(detail.usd) || 0), 0)
  const paidKhrNum   = moneyVersion === 1 ? newNativeTender?.paidKhr ?? 0 : activePaymentDetails.reduce((sum, detail) => sum + (parseFloat(detail.khr) || 0), 0)
  const totalPaid    = paidUsdNum + paidKhrNum / exchangeRate
  // S4-41: the status this sale will ACTUALLY be recorded with, for a status
  // the cashier is about to pick. The same kernel runs on the Worker's
  // POST /sales, so the picker cannot promise one status and the ledger
  // record another. Only `awaiting_payment` is ever rewritten, and only when
  // the tender already covers the total.
  const resolvePosSaleStatus = (requested: string): string => resolvePaidSaleStatus({
    requestedStatus: requested,
    paidUsd: paidUsdNum,
    paidKhr: paidKhrNum,
    totalUsd,
    exchangeRate,
    moneyPrecisionVersion: 1,
    isDelivery: !!active.isDelivery,
  })
  // Does the current tender cover the sale? paymentCoversSaleTotal is the one
  // definition of paid (covered within half a cent, exact integer units) that
  // POST /sales, the resolver above and every balance-due figure also use; the
  // checkout gate, the status picker and the change / short panel all read
  // this one answer. An unreadable amount or rate answers no.
  const posTenderCovers = (() => {
    try {
      return paymentCoversSaleTotal({ paidUsd: paidUsdNum, paidKhr: paidKhrNum, totalUsd, exchangeRate, moneyPrecisionVersion: 1 })
    } catch {
      return false
    }
  })()
  const computedNativeChange = (() => {
    if (moneyVersion !== 1) return null
    if (active.checkoutRequestId) {
      const usd = active.checkoutPayload?.change_usd, khr = active.checkoutPayload?.change_khr
      return typeof usd === 'number' && typeof khr === 'number' && Number.isFinite(usd) && Number.isFinite(khr) && usd >= 0 && khr >= 0 ? { changeUsd: usd, changeKhr: khr } : null
    }
    try { return nativeChangeAmounts({ paidUsd: paidUsdNum, paidKhr: paidKhrNum, payableUsd: totalUsd, exchangeRate, changeExchangeRate }) }
    catch { return null }
  })()
  const changeUsd    = moneyVersion === 1 && computedNativeChange && totalPaid >= totalUsd ? computedNativeChange.changeUsd : totalPaid - totalUsd
  // Change uses the dedicated change rate (see changeExchangeRate above); the
  // main rate still governs the amount owed and the customer's KHR payment.
  const changeKhr    = moneyVersion === 1 && computedNativeChange ? computedNativeChange.changeKhr : Math.round(changeUsd * changeExchangeRate)

  // Physical-cash cashier figures (business rule, Aug 31 2026): the whole-100៛
  // notes actually collected from / handed back to the customer. Display-only
  // hints -- the saved sale and printed receipt keep the exact figures above.
  // Collect rounds DOWN for cash (whole 100៛ notes, owner 27 Oct 2026), UP only
  // for a non-cash payment on a delivery order, and is exact for any other
  // walk-in; change always rounds DOWN. See utils/rielRounding.ts.
  const isWalkInSale = !active.isDelivery
  const isCashPayment = activePaymentDetails.every((d) => isCashPaymentMethod(d.method, posMethodKinds))
  const cashCollectKhr = cashierCollectKhr(totalKhr, { isCashPayment, isWalkIn: isWalkInSale })
  const cashChangeKhr = cashierChangeKhr(changeKhr)

  // A change typed by hand counts while its boxes are on the screen (the sale is paid) and hold text. It is compared with what is owed here, before
  // the order is sent: the Worker refuses the same amounts. The box says so once it is left or Complete is pressed, not while the cashier types.
  const changeTyped = !active.checkoutRequestId && posTenderCovers && (paidUsdNum > 0 || paidKhrNum > 0) && changeWasTyped(active)
  const changeProblem = changeTyped ? typedChangeProblem(active, { paidUsd: paidUsdNum, paidKhr: paidKhrNum, totalUsd, exchangeRate, changeExchangeRate }, { usd: changeUsd, khr: cashChangeKhr }, { t, fmtUSD, fmtKHR }) : null
  const changeBoxesText = (khr = active.changeGivenKhr) => JSON.stringify([active.id, active.changeGivenUsd, khr])
  const changeProblemShown = changeProblem !== null && changeCheckedText === changeBoxesText()
  const leaveChangeBox = () => {
    const typedKhr = parseFloat(active.changeGivenKhr)
    const changeGivenKhr = Number.isFinite(typedKhr) ? String(cashierChangeKhr(typedKhr)) : active.changeGivenKhr
    if (changeGivenKhr !== active.changeGivenKhr) patchActive({ changeGivenKhr })
    setChangeCheckedText(changeBoxesText(changeGivenKhr))
  }
  const refuseTypedChange = () => {
    setChangeCheckedText(changeBoxesText())
    document.getElementById(active.changeGivenUsd.trim() ? 'pos-change-given-usd' : 'pos-change-given-khr')?.focus()
    // The sentence under the boxes is drawn next and would sit behind the Complete bar.
    setTimeout(() => document.querySelector('[data-change-error]')?.scrollIntoView({ block: 'nearest' }))
    notify(changeProblem || t('invalid_actual_change_total'), 'error')
  }

  const handleDiscountUsd = (v: string) => {
    if (moneyVersion !== 1) return patchActive({ discountType: 'fixed', discountUsd: v, discountKhr: String(CURRENCY.usdToKhr(parseFloat(v) || 0, exchangeRate)) })
    let khr = ''
    try { khr = v.trim() ? String(multiplyMoney4(parsePosInternalAmount(v), exchangeRate)) : '' } catch { /* Keep invalid text visible for correction. */ }
    patchActive({ discountType: 'fixed', discountUsd: v, discountKhr: khr })
  }
  const handleDiscountKhr = (v: string) => {
    if (moneyVersion !== 1) return patchActive({ discountType: 'fixed', discountKhr: v, discountUsd: String(CURRENCY.khrToUsd(parseFloat(v) || 0, exchangeRate)) })
    let usd = ''
    try { usd = v.trim() ? String(divideMoney4(parsePosInternalAmount(v), exchangeRate)) : '' } catch { /* Keep invalid text visible for correction. */ }
    patchActive({ discountType: 'fixed', discountKhr: v, discountUsd: usd })
  }
  const handleDiscountPercent = (v: string) => patchActive({ discountType: 'percent', discountPercent: v })
  const handleDiscountType = (type: 'fixed' | 'percent') => patchActive({ discountType: type })
  const handleMembershipUnits = (value: string) => {
    const rawUnits = Math.max(0, parseInt(value || '0', 10) || 0)
    const units = Math.min(rawUnits, maxMembershipUnits)
    if (moneyVersion === 1) {
      try {
        const usd = multiplyMoney4(redeemValueUsdStep, units)
        patchActive({ membershipRedeemUnits: units ? String(units) : '', membershipDiscountUsd: units ? String(usd) : '', membershipDiscountKhr: units ? String(multiplyMoney4(usd, exchangeRate)) : '' })
      } catch { notify(t('money_precision_unavailable'), 'error') }
      return
    }
    patchActive({
      membershipRedeemUnits: units ? String(units) : '',
      membershipDiscountUsd: units ? String((units * redeemValueUsdStep).toFixed(2)) : '',
      membershipDiscountKhr: units ? String(Math.round(units * redeemValueKhrStep)) : '',
    })
  }

  useEffect(() => {
    // Before the member's points have been read there is no limit to hold the discount to.
    if (membershipInfo && membershipRedeemUnits > maxMembershipUnits) {
      handleMembershipUnits(String(maxMembershipUnits))
    }
  }, [membershipInfo, membershipRedeemUnits, maxMembershipUnits]) // eslint-disable-line react-hooks/exhaustive-deps

// Checkout
  const openStatusPicker = () => {
    if (loading || checkoutInFlightRef.current || active.cart.length === 0 || savingBlocked) return
    if (changeProblem) return refuseTypedChange()
    // A quantity or price still being typed is taken when its box is left. Leave it here, so that the status window opens on the numbers the cashier sees.
    const typing = document.activeElement as HTMLElement | null
    quantityRefusedRef.current = ''
    if (typing?.tagName === 'INPUT') typing.blur()
    // The line shows its old quantity again: the cashier looks before the sale goes on.
    const refused = quantityRefusedRef.current
    if (refused) { if (refused !== 'said') notify(t(refused), 'error'); return }
    // A sale already sent keeps the status it was sent with: Complete asks the server about it and has nothing to choose.
    if (active.checkoutRequestId) { void handleCheckout(); return }
    setStatusPickerFor(resolvedActiveId)
  }

  /** Asks about change that a bank payment brings, then saves what the page holds at the answer. Change typed in the boxes is already an answer, and a sale already sent was answered before. */
  const latestCheckoutRef = useRef<(saleStatus: string, orderId: string | null) => Promise<void>>(async () => {})
  const checkoutAfterQuestion = async (saleStatus: string, orderId: string | null) => {
    const question = changeTyped || active.checkoutRequestId ? null : bankChangeQuestion({ rows: activePaymentDetails, totalUsd, exchangeRate, kinds: posMethodKinds }, t, fmtUSD)
    if (question && !(await askToConfirm(question))) return
    await latestCheckoutRef.current(saleStatus, orderId)
  }

  const closeStatusPicker = useCallback(() => {
    if (loading || checkoutInFlightRef.current) return
    setStatusPickerFor(null)
  }, [loading])

  // The window opens only on a total that can be worked out. Judged once it is asked for, so a number typed a moment before is in.
  useLayoutEffect(() => {
    if (!statusPickerFor || active.checkoutRequestId || moneyVersion !== 1 || !v1Basket.error) return
    setStatusPickerFor(null)
    if (v1Basket.error instanceof SaleDiscountRefusedError && v1Basket.error.code === 'sale_discount_exceeds_subtotal') {
      const box = document.getElementById('pos-discount-usd')
      box?.focus()
      box?.scrollIntoView({ block: 'nearest' })
    }
    notify(pricingRefusalText(v1Basket.error), 'error')
  }, [statusPickerFor, v1Basket.error])

  const closeAddCustomerModal = useCallback(() => {
    if (savingCustomerRef.current) return
    setShowAddCustomer(false)
    setCustomerDuplicateCheck(null)
    setNewCustomerForm({ name: '', membership_number: '', phone: '', address: '' })
    resetQuickCustomerAddressPreset()
  }, [resetQuickCustomerAddressPreset])

  const closeAddDeliveryModal = useCallback(() => {
    if (savingDeliveryRef.current) return
    setShowAddDelivery(false)
    setDeliveryDuplicateCheck(null)
    setNewDeliveryForm({ name: '', phone: '', area: '' })
  }, [])

  /** The server answers a number it knows with the sale it saved under it. When that is not what was sent now, an earlier press landed after the order had been
   *  opened again and changed: the order stays open under a number of its own, and says which receipt to look at. */
  const keepChangedOrder = (orderId: string, result: unknown, saved: Record<string, unknown>, sent: Record<string, unknown> | undefined): boolean => {
    if (!sent || (result as { duplicate?: unknown } | null)?.duplicate !== true || savedSaleIsSent(saved, sent)) return false
    const earlierReceipt = String(saved.receipt_number || saved.id || ''), saleRequestId = newSaleRequestId()
    checkoutRequestIdsRef.current.delete(orderId)
    setOrders(previous => previous.map(order => order.id === orderId ? { ...order, saleRequestId, earlierReceipt, discountRequest: undefined, checkoutRequestId: '', checkoutPayload: undefined, checkoutReviewRequestId: undefined, checkoutReviewRate: undefined } : order))
    notify(t('pos_earlier_press_saved').replace('{number}', earlierReceipt), 'error')
    return true
  }

  /** The same sale, saved by an earlier press with another total, payment, status, change or delivery than this press sent: it is not sold again, and the page and
   *  its receipt say how it was saved, or the drawer would be wrong and nobody would know. */
  const notedReceipt = (result: unknown, saved: Record<string, unknown>, sent: Record<string, unknown> | undefined): Record<string, unknown> => {
    if (!sent || (result as { duplicate?: unknown } | null)?.duplicate !== true || !savedSaleIsSent(saved, sent)) return saved
    const otherwise = savedSalePaidOtherwise(saved, sent, { status: sale => getStatusBadgeLabel(saleStatusDisplay(sale).status, t), change: t('change'),
      delivery: t('delivery'), noDelivery: t('pos_no_delivery'), storePays: t('store_pays'), usd: fmtUSD, khr: fmtKHR })
    if (!otherwise) return saved
    const note = t('pos_saved_otherwise').replace('{saved}', () => otherwise.saved).replace('{sent}', () => otherwise.sent)
    notify(note, 'warning')
    return { ...saved, till_note: note }
  }

  /** `orderId` is the order the press was made for: only that one is ever sent. */
  const handleCheckout = async (saleStatus = 'completed', orderId: string | null | undefined = resolvedActiveId) => {
    if (loading || checkoutInFlightRef.current) return
    if (savingBlocked) return notify(savingBlockedText, 'error')
    // Another tab may have finished or changed this order since it was drawn here: say so and send nothing.
    takeOrdersFromOtherTab()
    const saved = ordersRef.current.find(order => order.id === orderId)
    if (!saved || orderId !== resolvedActiveId || (saved !== active && orderText(saved) !== orderText(active))) return notify(t(saved ? 'pos_order_changed_elsewhere' : 'pos_order_finished_elsewhere'), 'error')
    const checkoutScope = captureActorReadScope('pos-checkout')
    const orderKey = String(resolvedActiveId || 'pos-order')
    let sentBody = active.checkoutPayload
    const finishRecorded = (result: unknown) => {
      if (!isActorReadScopeCurrent(checkoutScope)) return
      try {
        const receipt = notedReceipt(result, canonicalSaleReceipt(result), sentBody)
        setReceiptQueue(queue => [...queue, receipt])
        checkoutRequestIdsRef.current.delete(orderKey)
        if (resolvedActiveId && !keepChangedOrder(resolvedActiveId, result, receipt, sentBody)) closeOrder(resolvedActiveId, true)
        // Announce first so read caches drop before the one authoritative reload;
        // POS skips its own echo (POS_CHECKOUT_SYNC_SOURCE), other pages hear it.
        window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'inventory', source: POS_CHECKOUT_SYNC_SOURCE } }))
        window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'sales', source: POS_CHECKOUT_SYNC_SOURCE } }))
        void loadCatalogData('POS catalog after checkout')
      } catch {
        // A confirmed commit with an incomplete snapshot is not a new sale.
        // Keep the exact pending request for receipt recovery; never print the
        // locally calculated request as if it were the saved receipt.
        notify(t('money_receipt_unavailable'), 'error')
      }
    }
    const pendingId = String(active.checkoutRequestId || checkoutRequestIdsRef.current.get(orderKey) || '').trim()
    if (pendingId) {
      checkoutInFlightRef.current = true; setLoading(true)
      try {
        // Old ownerless drafts remain intact for review, including when a
        // receipt exists. Never let receipt recovery adopt another owner.
        assertPosCheckoutOwner(active.checkoutPayload, user)
        const transport = await getSaleWriteTransport()
        assertActorSessionDispatchAllowed(checkoutScope)
        const proof = await transport.recoverSaleCreateReceipt(pendingId) as { committed?: boolean; response?: unknown }
        if (!isActorReadScopeCurrent(checkoutScope)) return
        if (proof.committed === true) { finishRecorded(proof.response); return }
        // No receipt cannot reconstruct an old id-only request, and a lookup
        // failure is never permission to create a fresh checkout identity.
        if (proof.committed !== false || !active.checkoutPayload) throw new SaleCheckoutRecoveryRequiredError()
        const frozen = frozenSaleCheckoutBody(pendingId, active.checkoutPayload)
        const result = await withLoaderTimeout(() => createPosSale(frozen, checkoutScope), 'Retry POS sale', POS_CHECKOUT_TIMEOUT_MS)
        if (!isActorReadScopeCurrent(checkoutScope)) return
        if (isSaleRecorded(result)) finishRecorded(result)
        else notify(saleSubmitRefusalText(result, t) ?? (localizeBranchRuleError(result.error, t) || t('error')), 'error')
      } catch (error) {
        if (isActorReadScopeCurrent(checkoutScope)) {
          if ((error as { code?: string })?.code === 'sale_pricing_quote_conflict') setOrders(previous => previous.map(order => order.id === resolvedActiveId && order.checkoutRequestId === pendingId ? { ...order, checkoutReviewRequestId: pendingId, checkoutReviewRate: Number((error as { params?: { exchange_rate?: unknown } }).params?.exchange_rate) || undefined } : order))
          const releaseKind = saleRefusalReleaseKind(error)
          if (releaseKind !== 'none') { if (await releaseCashShiftRefusal(pendingId, checkoutScope, finishRecorded, releaseKind)) return }
          if (discountApproval.refused(error)) return
          notify(saleSubmitRefusalText(error, t) ?? (getErrorMessage(error) === 'money_checkout_recovery_required' ? t('money_checkout_recovery_required') : getErrorMessage(error, t('error'))), 'error')
        }
      } finally { checkoutInFlightRef.current = false; setLoading(false) }
      return
    }
    if (moneyVersion !== 1) return notify(t('money_precision_unavailable'), 'error')
    if (v1Basket.error || !v1Basket.totals) return notify(pricingRefusalText(v1Basket.error), 'error')
    if (!newNativeTender) return notify(t('money_precision_unavailable'), 'error')
    if (!computedNativeChange) return notify(t('money_precision_unavailable'), 'error')
    try { moneyCapability.assertReady() } catch { moneyCapability.retry(); return notify(t('money_precision_unavailable'), 'error') }
    if (active.cart.length === 0)        return notify(t('cart_empty'), 'error')
    // Guardrail: a genuinely broken line (non-positive/NaN quantity, negative/
    // NaN price) or a negative grand total must never be submitted. A $0 line
    // stays allowed on purpose (a giveaway or a fully-discounted promo).
    const cartBlocker = findCheckoutBlocker(active.cart, { totalUsd })
    if (cartBlocker) {
      const blockerMessage = cartBlocker.code === 'invalid_quantity'
        ? `${t('pos_cart_invalid_quantity')}${cartBlocker.itemName ? `: ${cartBlocker.itemName}` : ''}`
        : cartBlocker.code === 'invalid_price'
          ? `${t('pos_cart_invalid_price')}${cartBlocker.itemName ? `: ${cartBlocker.itemName}` : ''}`
          : t('pos_cart_invalid_total')
      return notify(blockerMessage, 'error')
    }
    // A price above the cashier's limit is agreed before the customer pays: the window asks for the OK, and nothing is stored or sent.
    if (discountApproval.stopsSale()) return
    // Y10: an awaiting-payment sale is exactly the "decide the payment
    // later on the Sales page" flow -- requiring the full amount (and with
    // it a payment method) up front defeated it. Paid statuses keep the
    // gate: posTenderCovers, the one definition of paid POST /sales also
    // enforces, so a sale this gate lets through -- online or queued
    // offline -- is never answered with a 400 by the Worker.
    // The row says it inline; nothing is sent, and the cashier is told why.
    if (rielCashInvalidIds.size) return notify(t('riel_cash_not_hundreds'), 'error')
    if (saleStatus !== 'awaiting_payment' && !posTenderCovers) return notify(t('insufficient_amount'), 'error')
    if (changeProblem) return refuseTypedChange()
    // S4-41: the cashier could tender the full amount and still pick
    // "Not Paid", recording a settled sale as a debt. Resolve it here, with
    // the same shared kernel the Worker runs on POST /sales, so the body
    // that goes out already carries the status the sale will actually have.
    // The picker below greys Not Paid out in that case, so nothing changes
    // silently under the cashier.
    const recordedSaleStatus = resolvePosSaleStatus(saleStatus)
    if (loading || checkoutInFlightRef.current) return

    const invalidBranchItem = active.cart.find((item) => item.branch_id && !branchesById.has(Number(item.branch_id)))
    if (invalidBranchItem) {
      return notify(t('pos_cart_inactive_branch'), 'error')
    }

    if (branches.length > 1) {
      const missingBranchItem = active.cart.find((item) => !item.branch_id)
      if (missingBranchItem) {
        return notify(
          t('pos_cart_select_branch_for').replace('{name}', String(missingBranchItem.name || '')),
          'error',
        )
      }
    }

    checkoutInFlightRef.current = true
    setLoading(true)

    let submittedRequestId: string | null = null
    try {
    if (pricedCart.error || !pricedCart.quotes || pricedCart.quotes.size !== active.cart.length) throw new Error('money_precision_unavailable')
    const saleBranchId = cartTotals.branchIds.length === 1 ? cartTotals.branchIds[0] : null

    // Y2: ONE client_request_id per order until a checkout SUCCEEDS. The
    // server dedupes sales on it (unique index + early return), so after a
    // timeout/network failure the cashier can safely press Complete again --
    // if the first attempt actually landed, the retry returns that sale
    // instead of creating a second one. A fresh id per click (the old
    // behavior, generated inside the transport) made every retry a
    // potential duplicate sale.
    let clientRequestId = String(active.checkoutRequestId || '').trim() || checkoutRequestIdsRef.current.get(orderKey)
    if (!clientRequestId) {
      clientRequestId = String(active.saleRequestId || '').trim() || newSaleRequestId()
      // Persist before the network request starts. If iOS kills the process
      // after the server commits but before the response arrives, relaunching
      // and retrying the restored order reuses this exact idempotency key.
    }

    // Y10: with no payment typed on an awaiting-payment sale, record NO
    // payment method -- "Cash" here would be a fabrication; the method is
    // chosen later when the sale is completed on the Sales page.
    const hasPaymentInput = paidUsdNum > 0 || paidKhrNum > 0
    const actualChange = changeTyped ? typedChangeAmounts(active) : null

    const device = getClientDeviceInfo()
    const checkoutCustomer: CustomerRecord = isSelectableCustomerIdentity(active.customer)
      ? active.customer
      : { ...EMPTY_CUSTOMER }
    const saleData = {
      client_request_id: clientRequestId,
      money_precision_version: 1,
      cashier_id:   user?.id || null,
      // Store the USERNAME as the cashier display (cashier_id is the real link).
      // Keeps new sales consistent with historical ones and with the rename
      // cascade, which writes the username into cashier_name too.
      cashier_name: (user as { username?: string } | null | undefined)?.username || user?.name || '',
      customer_name:    checkoutCustomer.name    || null,
      customer_id:      checkoutCustomer.id      || null,
      customer_membership_number: checkoutCustomer.membership_number || null,
      customer_phone:   checkoutCustomer.phone   || null,
      // N21: the receipt and the sale detail print this snapshot, so it is
      // the display address, not the Contact Options JSON a linked customer
      // carries in customers.address.
      customer_address: contactDisplayAddress(checkoutCustomer.address) || null,
      branch_id: saleBranchId,
      items: active.cart.map(i => ({
        id:                i.id,
        name:              i.name,
        quantity:          i.quantity,
        price_usd:         i.applied_price_usd,
        price_khr:         i.applied_price_khr,
        applied_price_usd: i.applied_price_usd,
        applied_price_khr: i.applied_price_khr,
        price_mode:        i.price_mode || 'selling',
        product_discount_type: i.product_discount_type || null,
        product_discount_label: i.product_discount_label || null,
        product_discount_usd: i.product_discount_usd || 0,
        product_discount_khr: i.product_discount_khr || 0,
        base_price_usd:    i.base_price_usd ?? i.applied_price_usd,
        base_price_khr:    i.base_price_khr ?? i.applied_price_khr,
        ...typedPriceFields(i),
        manual_discount_type:  i.manual_discount_type  || null,
        manual_discount_value: i.manual_discount_value || 0,
        manual_discount_usd:   i.manual_discount_usd   || 0,
        manual_discount_khr:   i.manual_discount_khr   || 0,
        cost_price_usd:    i.cost_price_usd ?? i.purchase_price_usd ?? null,
        cost_price_khr:    i.cost_price_khr ?? i.purchase_price_khr ?? null,
        purchase_price_usd: i.purchase_price_usd ?? null,
        purchase_price_khr: i.purchase_price_khr ?? null,
        total:     pricedCart.quotes!.get(getCartLineId(i))!.total_usd,
        // Server compares the exact line quote before storing its own snapshot.
        client_line_key: pricedCart.quotes!.get(getCartLineId(i))!.client_line_key,
        pricing_source: pricedCart.quotes!.get(getCartLineId(i))!.pricing_source,
        pricing_quote: pricedCart.quotes!.get(getCartLineId(i))!.pricing_quote,
        total_usd: pricedCart.quotes!.get(getCartLineId(i))!.total_usd,
        total_khr: pricedCart.quotes!.get(getCartLineId(i))!.total_khr,
        branch_id: i.branch_id || null,
        batch_id:          i.batch_id || null,
        batch_label:       i.batch_label || null,
        batch_expiry_date: i.batch_expiry_date || null,
        unlotted_stock:     i.unlotted_stock === true,
        damaged_lot_id:    i.damaged_lot_id || null,
      })),
      subtotal_usd: subtotalUsd, subtotal_khr: subtotalKhr,
      discount_usd: discUsd,    discount_khr: discKhr,
      membership_discount_usd: isSelectableCustomerIdentity(active.customer) ? membershipDiscUsd : 0,
      membership_discount_khr: isSelectableCustomerIdentity(active.customer) ? membershipDiscKhr : 0,
      membership_points_redeemed: isSelectableCustomerIdentity(active.customer) ? membershipRedeemUnits * redeemPointsStep : 0,
      loyalty_accrual: loyaltyAccrual,
      tax_usd:      taxUsd,     tax_khr:      taxKhr,
      total_usd:    totalUsd,   total_khr:    totalKhr,
      payment_method:   recordedSaleStatus === 'awaiting_payment' && !hasPaymentInput ? '' : paymentMethodSummary(activePaymentDetails),
      payment_details: recordedSaleStatus === 'awaiting_payment' && !hasPaymentInput ? [] : newNativeTender.details,
      payment_currency: (paidUsdNum > 0 && paidKhrNum > 0) ? 'MIXED' : paidKhrNum > 0 ? 'KHR' : 'USD',
      amount_paid_usd: paidUsdNum,
      amount_paid_khr: paidKhrNum,
      // Only typed text marks these as the actual native amounts handed back.
      // Explicit zero counts; an emptied box and the computed-fill shortcut
      // keep the canonical dual fallback and send no intent marker.
      change_usd: actualChange ? actualChange.usd : Math.max(0, changeUsd),
      change_khr: actualChange ? actualChange.khr : Math.max(0, changeKhr),
      ...(actualChange ? { change_is_actual: true } : {}),
      exchange_rate: exchangeRate,
      is_delivery:               active.isDelivery ? 1 : 0,
      delivery_contact_id:       active.selectedDelivery?.id      || null,
      delivery_contact_name:     active.selectedDelivery?.name    || null,
      delivery_contact_phone:    active.selectedDelivery?.phone   || null,
      delivery_contact_address:  deliveryDisplayAddress(active.selectedDelivery?.address) || null,
      delivery_fee_usd:          feeUsd,
      delivery_fee_khr:          feeKhr,
      delivery_fee_paid_by:      active.isDelivery ? active.deliveryFeePaidBy : DELIVERY_FEE_PAYER.CUSTOMER,
      // P6: only sent when the cashier typed one -- absent stays NULL on
      // the sale so stats can tell "not recorded" from "cost 0".
      delivery_actual_cost_usd:  active.isDelivery && String(active.deliveryActualCostUsd || '').trim() !== '' ? (parseFloat(active.deliveryActualCostUsd) || 0) : undefined,
      sale_status: recordedSaleStatus,
      discount_request_id: active.discountRequest?.id,
      client_time: device.clientTime,
      device_tz: device.deviceTz || '',
      device_name: device.deviceName || null,
    }

      moneyCapability.assertReady()
      assertActorSessionDispatchAllowed(checkoutScope)
      const frozen = frozenSaleCheckoutBody(clientRequestId, undefined, () => stampOfflineSaleOwner(saleData))
      assertPosCheckoutOwner(frozen, user)
      sentBody = frozen
      submittedRequestId = clientRequestId
      // The order keeps this number when it is refused and opened again: a refused number was never recorded, and two tabs that press the order in the same
      // moment then send the same one, so that the server answers the second with the first sale.
      const durableOrders = ordersRef.current.map(order => order.id === resolvedActiveId ? { ...order, saleRequestId: clientRequestId, checkoutRequestId: clientRequestId, checkoutPayload: frozen } : order)
      const serialized = JSON.stringify(durableOrders)
      writePosDraft(posOrdersStorageKey, serialized)
      if (readPosStorage('local', posOrdersStorageKey) !== serialized && readPosStorage('session', posOrdersStorageKey) !== serialized) throw new SaleCheckoutRecoveryRequiredError()
      assertActorSessionDispatchAllowed(checkoutScope)
      checkoutRequestIdsRef.current.set(orderKey, clientRequestId)
      ordersRef.current = durableOrders
      setOrders(durableOrders)
      const result = await withLoaderTimeout(
        () => createPosSale(frozen, checkoutScope),
        'Create POS sale',
        POS_CHECKOUT_TIMEOUT_MS,
      )
      if (!isActorReadScopeCurrent(checkoutScope)) return
      // The server returns the sale itself ({ id, receiptNumber, ... }) with no
      // top-level success flag, so the old raw success-flag check treated every
      // committed online sale as a failure -- an error toast, no receipt, the
      // order left open, while the sale had in fact landed. isSaleRecorded reads
      // the real signal: an id (or an explicit success) and no error.
      if (isSaleRecorded(result)) {
        finishRecorded(result)
      } else {
        // A warehouse line refused by the Worker reads back as the pack
        // sentence the sheet's greyed pill shows, not as the server's
        // English -- this is the path a stale tab actually arrives on.
        notify(saleSubmitRefusalText(result, t) ?? (localizeBranchRuleError(result.error, t) || t('error')), 'error')
      }
    } catch (e) {
      if (!isActorReadScopeCurrent(checkoutScope)) return
      const releaseKind = submittedRequestId ? saleRefusalReleaseKind(e) : 'none'
      if (submittedRequestId && releaseKind !== 'none') { if (await releaseCashShiftRefusal(submittedRequestId, checkoutScope, finishRecorded, releaseKind)) return }
      if (discountApproval.refused(e)) return
      if (submittedRequestId && (e as { code?: string })?.code === 'sale_pricing_quote_conflict') setOrders(previous => previous.map(order => order.id === resolvedActiveId && order.checkoutRequestId === submittedRequestId ? { ...order, checkoutReviewRequestId: submittedRequestId!, checkoutReviewRate: Number((e as { params?: { exchange_rate?: unknown } }).params?.exchange_rate) || undefined } : order))
      // Y2: a timeout is NOT a confirmed failure -- the request keeps
      // running server-side and may commit. Say so, and say that retrying
      // is safe (the stable client_request_id makes the retry return the
      // recorded sale instead of duplicating it).
      if ((e as { code?: string } | null)?.code === 'loader_timeout') {
        notify(posCopy(
          'The server has not confirmed this sale yet. It may still be recorded - pressing Complete again is safe and will NOT create a duplicate.',
          'ម៉ាស៊ីនមេមិនទាន់បញ្ជាក់ការលក់នេះទេ។ វាប្រហែលជាត្រូវបានកត់ត្រា - ចុច Complete ម្តងទៀតដោយសុវត្ថិភាព វានឹងមិនបង្កើតច្បាប់ចម្លងទេ។',
        ), 'error')
      } else {
        notify(saleSubmitRefusalText(e, t) ?? localizeBranchRuleError(getErrorMessage(e, t('error') || 'Error'), t), 'error')
      }
    } finally {
      checkoutInFlightRef.current = false
      setLoading(false)
    }
  }

  latestCheckoutRef.current = handleCheckout

  /** The customer box opens, where the line about the customer stays until another one is chosen. */
  const sayCustomerGone = (name: unknown): void => {
    setShowCustomer(true)
    if (cartViewMode === 'products') setPersistedCartViewMode('all')
    notify(t('pos_customer_gone').replace('{name}', () => String(name || '')), 'error')
  }

  // R40: the Worker refused cash for want of an open shift BEFORE writing anything (and after its duplicate lookup, so this request never committed): the
  // frozen checkout is released so the cart stays editable and the tender can change, and the shift gate re-reads the till's shift (opening prompt or closed state).
  const releaseCashShiftRefusal = async (requestId: string, scope: ReturnType<typeof captureActorReadScope>, finishRecorded: (result: unknown) => void, releaseKind: ReturnType<typeof saleRefusalReleaseKind>): Promise<boolean> => {
    const orderId = resolvedActiveId
    const transport = await getSaleWriteTransport().catch(() => null)
    const outcome = transport ? await cashShiftRefusalOutcome((id) => transport.recoverSaleCreateReceipt(id), requestId) : { kind: 'keep' as const }
    if (!isActorReadScopeCurrent(scope)) return true
    if (outcome.kind === 'recorded') { finishRecorded(outcome.response); return true }
    if (outcome.kind !== 'release') return false
    const orderKey = String(orderId || 'pos-order')
    if (checkoutRequestIdsRef.current.get(orderKey) === requestId) checkoutRequestIdsRef.current.delete(orderKey)
    const goneCustomer = releaseKind === 'customer' ? ordersRef.current.find(order => order.id === orderId)?.customer : null
    setOrders(previous => previous.map(order => {
      if (order.id !== orderId || order.checkoutRequestId !== requestId) return order
      const freed = { ...order, checkoutRequestId: '', checkoutPayload: undefined, checkoutReviewRequestId: undefined }
      return (goneCustomer && withoutGoneCustomer(freed, goneCustomer.id)) || freed
    }))
    if (releaseKind === 'shift') window.dispatchEvent(new Event(SHIFT_STATE_CHANGED_EVENT))
    if (goneCustomer?.id == null) return false
    sayCustomerGone(goneCustomer.name)
    return true
  }

  const reviewCheckoutPrices = async () => {
    const orderId = resolvedActiveId, order = ordersRef.current.find(entry => entry.id === orderId)
    if (loading || checkoutInFlightRef.current || !order?.checkoutRequestId || order.checkoutReviewRequestId !== order.checkoutRequestId) return
    const requestId = order.checkoutRequestId, scope = captureActorReadScope('pos-price-review')
    checkoutInFlightRef.current = true
    setLoading(true)
    try {
      assertPosCheckoutOwner(order.checkoutPayload, user)
      const transport = await getSaleWriteTransport()
      assertActorSessionDispatchAllowed(scope)
      const proof = await transport.recoverSaleCreateReceipt(requestId) as { committed?: boolean; response?: unknown }
      if (!isActorReadScopeCurrent(scope)) return
      if (proof.committed === true) {
        const receipt = notedReceipt(proof.response, canonicalSaleReceipt(proof.response), order.checkoutPayload)
        setReceiptQueue(previous => [...previous, receipt as SaleResult])
        if (!keepChangedOrder(orderId, proof.response, receipt, order.checkoutPayload)) closeOrder(orderId, true)
        return
      }
      if (proof.committed !== false) throw new SaleCheckoutRecoveryRequiredError()
      const { getProductsByIds } = await import('../../api/productReadTransport.ts')
      assertActorSessionDispatchAllowed(scope)
      moneyCapability.assertReady()
      // The shop's rate may be what changed: the cart opens at the one read now.
      const rate = parseFloat(String((await loadSettings({ force: true }) as { exchange_rate?: unknown }).exchange_rate || '4100'))
      if (!isActorReadScopeCurrent(scope)) return
      // A read that failed, or that is still behind, answers the settings on the screen: at that rate the sale would be refused again.
      if (order.checkoutReviewRate && rate !== order.checkoutReviewRate) {
        // Not the rate the sale was quoted at either: the shop may have changed it once more. The same answer to the next press settles it.
        if (rate !== order.checkoutPayload?.exchange_rate) setOrders(previous => previous.map(entry => entry.id === orderId && entry.checkoutRequestId === requestId ? { ...entry, checkoutReviewRate: rate } : entry))
        notify(t('pos_rate_not_read'), 'error')
        return
      }
      const response = await getProductsByIds(order.cart.map(item => item.id), { surface: 'pos', money_precision_version: 1, metadata: '1', pricing_review: Date.now() }) as { items?: ProductRecord[]; promotion_rules?: PromotionRule[] }
      if (!isActorReadScopeCurrent(scope)) return
      if (!Array.isArray(response.items) || !Array.isArray(response.promotion_rules)) throw new Error('money_precision_unavailable')
      const byId = new Map(response.items.map(item => [Number(item.id), item]))
      const cart = order.cart.map(item => {
        const fresh = byId.get(Number(item.id))
        if (!fresh) throw new Error('money_precision_unavailable')
        // Refresh pricing context only: lot, quantity, manual override and
        // branch intent remain exactly what the cashier chose.
        return { ...item, pricing_product: fresh }
      })
      // A discount given by hand may now be above the price: the opened order says so, and there it can be lowered.
      try { quoteSaleCartLines(cart, response.promotion_rules, rate) } catch (error) { if (!(error instanceof SaleDiscountRefusedError)) throw error }
      const current = ordersRef.current.find(entry => entry.id === orderId)
      if (current?.checkoutRequestId !== requestId || current.checkoutReviewRequestId !== requestId) throw new SaleCheckoutRecoveryRequiredError()
      assertActorSessionDispatchAllowed(scope)
      const next = ordersRef.current.map(entry => entry.id === orderId ? { ...entry, cart, checkoutRequestId: '', checkoutPayload: undefined, checkoutReviewRequestId: undefined, checkoutReviewRate: undefined } : entry)
      const serialized = JSON.stringify(next)
      writePosDraft(posOrdersStorageKey, serialized)
      if (readPosStorage('local', posOrdersStorageKey) !== serialized && readPosStorage('session', posOrdersStorageKey) !== serialized) throw new SaleCheckoutRecoveryRequiredError()
      assertActorSessionDispatchAllowed(scope)
      checkoutRequestIdsRef.current.delete(orderId)
      ordersRef.current = next
      setPromotionRules(response.promotion_rules)
      setPromotionReadVersion(1)
      setOrders(next)
    } catch (error) {
      if (isActorReadScopeCurrent(scope)) notify(getErrorMessage(error, t('money_precision_unavailable')), 'error')
    } finally {
      checkoutInFlightRef.current = false
      setLoading(false)
    }
  }

  /** The current prices, promotions and exchange rate for an order that was not sent: what the review step above does for one that was. */
  const updateOrderPrices = async (orderId: string) => {
    const order = ordersRef.current.find(entry => entry.id === orderId)
    if (!order) return
    const { getProductsByIds } = await import('../../api/productReadTransport.ts')
    const [response] = await Promise.all([
      getProductsByIds(order.cart.map(item => item.id), { surface: 'pos', money_precision_version: 1, metadata: '1', pricing_review: Date.now() }) as Promise<{ items?: ProductRecord[]; promotion_rules?: PromotionRule[] }>,
      loadSettings({ force: true }),
    ])
    if (!Array.isArray(response.items) || !Array.isArray(response.promotion_rules)) return
    const byId = new Map(response.items.map(item => [Number(item.id), item]))
    setPromotionRules(response.promotion_rules)
    setPromotionReadVersion(1)
    setOrders(previous => previous.map(entry => entry.id === orderId && !entry.checkoutRequestId
      ? { ...entry, cart: entry.cart.map(item => ({ ...item, pricing_product: byId.get(Number(item.id)) ?? item.pricing_product })) } : entry))
  }

// Render
  const catalogControlsDisabled = catalogRefreshing

  const posPager = (
    <PaginationControls
      page={productPage}
      pageSize={productPageSize}
      totalItems={productTotal}
      label={productCountLabel}
      t={t}
      compact
      rangeAsPageSize
      onPageChange={setProductPage}
      onPageSizeChange={(size) => {
        setProductPageSize(size)
        setProductPage(1)
      }}
    />
  )
  return (
    <div className="flex flex-col h-full overflow-hidden [&_.input]:min-h-9 [&_.input]:py-1.5 [&_.btn-primary]:min-h-9 [&_.btn-primary]:px-2 [&_.btn-primary]:py-1.5 [&_.btn-secondary]:min-h-9 [&_.btn-secondary]:px-2 [&_.btn-secondary]:py-1.5">

      {/* Mobile tab bar */}
      <div className="md:hidden flex flex-shrink-0 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
        <button onClick={() => setMobileView('products')} className={`flex-1 py-2.5 text-sm font-medium ${mobileView === 'products' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-gray-500'}`}>{t('products') || 'Products'}</button>
        <button onClick={() => setMobileView('cart')}     className={`flex-1 py-2.5 text-sm font-medium relative ${mobileView === 'cart' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-gray-500'}`}>
          {t('cart') || 'Cart'}
          {active.cart.length > 0 && <span className="absolute top-1.5 right-1/4 w-4 h-4 bg-blue-600 text-white text-[10px] rounded-full flex items-center justify-center font-bold">{active.cart.length}</span>}
        </button>
      </div>

      {/* Two-panel main layout */}
      <div ref={mainPanelsRef} className="flex flex-1 min-h-0 overflow-x-auto overflow-y-hidden">

        {/* Left: Products panel */}
        <div className={`relative flex flex-col flex-1 min-h-0 min-w-0 bg-gray-50 dark:bg-gray-900 md:min-w-[18rem] lg:min-w-[22rem] ${mobileView === 'cart' ? 'hidden md:flex' : 'flex'}`}>

          {/* Filter bar */}
          <div className="flex-shrink-0 p-2.5 space-y-1.5 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
            {/* Search + AND/OR + Filter toggle -- one row at every
                breakpoint. AND/OR is now a single alternating button (click
                to flip AND<->OR) instead of a two-option switch, so it
                keeps a fixed compact width and never needs to wrap onto
                its own row below the search box. Placeholder stays short
                (the AND/OR button right next to it already shows the match
                mode) so the input doesn't need as much width to read clearly. */}
            <div className="flex items-center gap-1.5">
              <input
                ref={searchRef}
                className="input min-w-0 flex-1 h-9 px-2 py-1.5 text-base md:text-sm"
                placeholder={`${t('search') || 'Search'} ${t('products') || 'products'}...`}
                title={searchMode === 'AND'
                  ? (t('search_mode_and_hint') || 'Matching ALL terms - change in Filters to match ANY term instead')
                  : (t('search_mode_or_hint') || 'Matching ANY term - change in Filters to match ALL terms instead')}
                value={search}
                onChange={e => { pendingScanRef.current = null; changeSearch(e.target.value) }}
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
              />
              <ScanSearchButton onDetected={applyScan} t={t} />
              {/* AND/OR toggle no longer sits here as its own button (Aug
                  19 2026 UI request) -- reachable again from inside the
                  Filter menu (search_mode section, see FilterPanel.tsx). */}
              {/* Filter trigger + popover, self-contained (shared FilterMenu handles
                  positioning, outside-click, Escape, and per-section search). */}
              <Suspense fallback={null}>
                <FilterPanel
                  t={t}
                  disabled={catalogControlsDisabled}
                  onOpenChange={setFilterOpen}
                  categories={categories}
                  brands={posBrands}
                  branches={branches}
                  suppliers={posSuppliers}
                  categoryFilter={categoryFilter}   setCategoryFilter={setPersistedCat}   setCategoryFilterBatch={setPersistedCatBatch}
                  brandFilter={brandFilter}         setBrandFilter={setPersistedBrand}
                  branchFilter={branchFilter}       setBranchFilter={setPersistedBranch}
                  stockFilter={stockFilter}         setStockFilter={setPersistedStock}
                  groupFilter={groupFilter}         setGroupFilter={setPersistedGroup}
                  supplierFilter={supplierFilter}   setSupplierFilter={setPersistedSupplier}
                  searchMode={searchMode}           setSearchMode={setSearchMode}
                />
              </Suspense>
            </div>

            {searchTerms.length > 1 && (
              <div className="flex gap-1 flex-wrap">{searchTerms.map((term, i) => <span key={i} className="badge-blue text-xs">{term}</span>)}</div>
            )}

          </div>

          {/* Product grid. `page-scroll` (also used by every other admin
              page's own scroll container) is what the mobile top bar's
              auto-hide-on-scroll hook (App.tsx's useMobileHeaderAutoHide,
              via getScrollTarget) looks for -- POS previously had no
              element with this class at all, so on this page specifically
              the scroll-position read always fell back to the (never
              moving, since POS scrolls internally) window scrollTop and
              the top bar could never hide, unlike every other page. */}
          <div ref={productScrollRef} className="page-scroll flex-1 overflow-y-auto overflow-x-hidden p-3">
                        {/* Horizontal A-Z filter bar removed (Part 218 UI request --
                same rollout as Products.tsx/Inventory.tsx's own removal
                notes above). Replaced by the vertical AlphaIndexRail
                rendered further down. Unlike those two pages, POS keeps
                its server-side filtering behavior underneath (see
                jumpToInitial's comment) -- so a small chip here is the
                only remaining on-screen indicator of which letter is
                active, replacing the old bar's own highlighted-button
                state. */}
            {initialFilter !== 'all' && (
              <div className="mb-3 flex items-center gap-2">
                <span className="badge-blue inline-flex items-center gap-1.5 text-xs">
                  {(posCopy('Letter', 'អក្សរ'))}: {initialFilter}
                  <button
                    type="button"
                    className="ml-0.5 rounded-full px-1 font-bold hover:bg-blue-700/20"
                    onClick={() => setPersistedInitial('all')}
                    aria-label={posCopy('Clear letter filter', 'សម្អាតត្រងអក្សរ')}
                  >
                    ×
                  </button>
                </span>
              </div>
            )}
            {/* The "Refreshing..." banner used to also render here, above
                the pagination controls, in addition to the identical
                message shown inside the empty-grid state further down --
                same on-screen duplication as Products.tsx. Removed; the
                grid's own empty/refreshing state (below) is enough. */}
            {searchTooShort ? (
              <p className="mb-3 text-center text-sm text-gray-500" role="status">{t('search_type_one_more')}</p>
            ) : (
            <div className="mb-3 flex justify-center">
              <TopPager>{posPager}</TopPager>
            </div>
            )}
            <div className={searchTooShort ? 'pos-product-grid opacity-50' : 'pos-product-grid'}>
              {pagedProductCards.map(p => {
                const handlers = getProductCardHandlers(p)
                return (
                  <ProductCard
                    posPresentation
                    key={p.id}
                    product={p}
                    scanHit={p.id === scanHitId}
                    variants={getVariantChoices(p)}
                    groupMeta={p.__groupMeta || null}
                    getStock={getPosCardStock}
                    lowStockConfig={lowStockConfig}
                    promotionRules={promotionRules}
                    exchangeRate={exchangeRate}
                    fmtUSD={fmtUSD}
                    fmtKHR={fmtKHR}
                    t={t}
                    copy={posCopy}
                    onOpen={handlers.onOpen}
                    onOpenImage={handlers.onOpenImage}
                  />
                )
              })}
              {visibleProductCards.length === 0 && (
                <div className="col-span-full text-center py-12 text-gray-400">
                  {catalogRefreshing ? (
                    t('refreshing') || 'Refreshing...'
                  ) : catalogLoadError ? (
                    <div className="flex flex-col items-center gap-2">
                      <p role="alert" className="ui-error"><Sentences text={catalogLoadError} /></p>
                      <button
                        type="button"
                        onClick={() => void loadCatalogData('POS catalog retry', { forceMetadata: true })}
                        className="px-4 py-1.5 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700"
                      >
                        {posCopy('Try again', 'ព្យាយាមម្តងទៀត')}
                      </button>
                    </div>
                  ) : scanMiss ? (
                    <ScanMissNotice miss={scanMiss} t={t} onClearFilters={clearPosFilterSelections} />
                  ) : hasActivePosFilters ? (
                    <div className="flex flex-col items-center gap-2">
                      <p>{posCopy('No products match your filters', 'គ្មានទំនិញត្រូវនឹងការត្រងទេ')}</p>
                      <button
                        type="button"
                        onClick={clearAllPosFilters}
                        className="px-4 py-1.5 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700"
                      >
                        {posCopy('Clear filters', 'សម្អាតត្រង')}
                      </button>
                    </div>
                  ) : (
                    t('no_data')
                  )}
                </div>
              )}
            </div>
            {/* A second pager at the BOTTOM of the scrollable grid (user
                request): after scrolling through a page of product cards you
                can go next/prev or change the page / per-page size without
                scrolling back up to the top pager. Only shown when there is
                more than one page so it never clutters a short grid. */}
            {productTotal > productPageSize && !searchTooShort ? (
              <div className="mt-3 flex justify-center">
                {posPager}
              </div>
            ) : null}
          </div>

          <AlphaIndexRail letters={visibleInitialLetters} onJump={jumpToInitial} label={t('jump_to_letter') || 'Jump to letter'} />
        </div>

        {/* Drag handle -- resizes the cart panel (desktop/tablet only; the
            mobile products/cart tab split above never shows this since
            only one panel is visible at a time there). Double-click resets
            to the default width. */}
        <div
          className={`hidden md:flex relative w-2 flex-shrink-0 cursor-col-resize items-center justify-center group ${cartResizing ? 'bg-blue-200 dark:bg-blue-900/40' : 'hover:bg-blue-100 dark:hover:bg-blue-900/30'}`}
          onMouseDown={(event) => { event.preventDefault(); startCartResize(event.clientX) }}
          onTouchStart={(event) => { if (event.touches[0]) startCartResize(event.touches[0].clientX) }}
          onDoubleClick={resetCartWidth}
          role="separator"
          aria-orientation="vertical"
          aria-label={t('resize_cart_panel') || 'Resize cart panel'}
          title={t('resize_cart_panel_tip') || 'Drag to resize, double-click to reset'}
        >
          <div className="h-14 w-1 rounded-full bg-gray-300 dark:bg-gray-600 group-hover:bg-blue-400 group-hover:h-20 transition-all" />
        </div>

        {/* Right: Cart panel */}
        <div
          ref={cartPanelRef}
          className={`flex flex-col flex-shrink-0 w-full bg-white dark:bg-gray-800 border-l border-gray-200 dark:border-gray-700 h-full min-h-0 ${mobileView === 'products' ? 'hidden md:flex' : 'flex'}`}
          style={isDesktopViewport ? { width: `${fittedCartWidthPx}px`, minWidth: `${fittedCartWidthPx}px` } : undefined}
        >

          {/* Order tabs. N4: the Shift-history / End-Shift group used to sit
              INSIDE this scroller with `ml-auto`. From the third order tab on,
              the row overflows, `ml-auto` stops pushing anything, and that
              group is carried off the right edge -- on a phone the controls
              were reachable only by swiping the tab strip sideways. The
              scroller now holds only the order tabs; the shift buttons are its
              siblings in one wrapping row (the group is display: contents), so
              a third button drops alone to a second line right-aligned instead
              of the whole group wrapping into a third. */}
          <div className="flex-shrink-0 flex flex-wrap justify-end gap-x-1 w-full min-w-0 items-center border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900">
          <div className="flex min-w-[7rem] flex-1 items-center gap-1 px-2 py-1.5 overflow-x-auto scroll-x">
            {orders.map((order, orderIndex) => (
              <div key={order.id} className={`flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium whitespace-nowrap flex-shrink-0 transition-colors cursor-pointer
                ${resolvedActiveId === order.id ? 'bg-blue-600 text-white' : 'bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-400 border border-gray-200 dark:border-gray-700 hover:border-blue-400'}`}
                onClick={() => setActiveId(order.id)}
              >
                {/* The tab name is positional (createEmptyOrder numbers it by
                    position and closing a tab renumbers the rest), so it is
                    rendered from the position in the operator's language
                    rather than from the English label stored on the order. */}
                <span>{t('pos_order_n').replace('{n}', String(orderIndex + 1))}</span>
                {order.cart.length > 0 && (
                  <span className={`w-4 h-4 rounded-full flex items-center justify-center text-[10px] font-bold flex-shrink-0 ${resolvedActiveId === order.id ? 'bg-white/30 text-white' : 'bg-blue-600 text-white'}`}>{order.cart.length}</span>
                )}
                {resolvedActiveId === order.id ? null : <DiscountAnswerMark request={order.discountRequest} t={t} />}
                {orders.length > 1 && (
                  <button
                    type="button"
                    aria-label={t('close') || 'Close'}
                    // On a touch screen only the open order has its x, so that a touch meant to open an order cannot remove it.
                    className={`flex h-6 w-6 flex-shrink-0 items-center justify-center rounded text-sm leading-none opacity-60 [--hit-x:-0.375rem] hover:opacity-100 hover:bg-black/10 ${resolvedActiveId === order.id ? '' : '[@media(pointer:coarse)]:hidden'}`}
                    onClick={e => { e.stopPropagation(); void askToEmptyOrder(order.id, 'close') }}
                  >
                    x
                  </button>
                )}
              </div>
            ))}
            {orders.length < LAYOUT.MAX_CONCURRENT_ORDERS && (
              <button onClick={addNewOrder} className="w-6 h-6 flex-shrink-0 flex items-center justify-center rounded-lg bg-white dark:bg-gray-800 border border-dashed border-gray-300 dark:border-gray-600 hover:border-blue-400 text-gray-400 hover:text-blue-600 text-sm font-bold transition-colors" title={t('pos_new_order_tab')} aria-label={t('pos_new_order_tab')}>+</button>
            )}
          </div>
          {/* Shift history remains visible before opening, while open, after
              close, and for shift-exempt administrators. End Shift remains
              the current-day compatible action and appears only while the
              current row can actually be closed. */}
          <div className="contents [&>*]:my-1.5 [&>*:last-child]:mr-1">
            <ShiftHistoryPanel branchId={primaryBranchFilterId} compact label={t('shift_code')} />
            <EndShiftButton branchId={primaryBranchFilterId} />
          </div>
          </div>

          {/* Cart panel view toggle -- lets the person collapse to just the
              product line-items or just the customer/delivery/discount/
              payment section instead of always seeing both stacked with
              the details half capped short. 'All' (default) keeps the
              exact previous layout unchanged. */}
          <div className="flex-shrink-0 flex items-center gap-1 px-2 py-1 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900">
            {([
              ['products', t('products') || 'Products'],
              ['all',      t('all') || 'All'],
              ['details',  t('details') || 'Details'],
            ] as const).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setPersistedCartViewMode(mode)}
                className={`flex-1 min-h-7 rounded-lg text-xs font-medium transition-colors ${cartViewMode === mode ? 'bg-blue-600 text-white' : 'text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800'}`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Cart items -- its own independent scroll region, given first
              claim on the available space. Previously this shared one
              scroll container with the customer/delivery/discount/payment
              section below, so a cart with many edited lines pushed the
              payment section far down and scrolling either one moved the
              other -- easy to lose your place while editing. Now the cart
              list scrolls on its own and the summary section below never
              shifts because of it. */}
          <div className={`min-h-0 overflow-y-auto ${cartViewMode === 'details' ? 'hidden' : 'flex-1'}`}>
            <div>
              {active.cart.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-10 text-gray-400 gap-2">
                  {/* Was a big text-4xl "Cart" word -- inconsistent with the
                      single-symbol empty-state pattern used elsewhere
                      (Products.tsx/Inventory.tsx's "!" for errors), and
                      untranslated. A real icon fixes both at once. */}
                  <ShoppingCart className="h-10 w-10" aria-hidden="true" />
                  <p className="text-sm">{t('cart_empty')}</p>
                  <p className="text-xs">{t('tap_product_to_add')||'Tap a product to add it'}</p>
                </div>
              ) : (
                <>
                  {active.checkoutRequestId ? <div role="status" className="px-3 py-2 text-xs text-amber-800 dark:text-amber-300"><p><Sentences text={t('money_checkout_recovery_required')} /></p>{active.checkoutReviewRequestId === active.checkoutRequestId ? <button type="button" className="btn-secondary mt-2" disabled={loading} onClick={reviewCheckoutPrices}>{posCopy('Review prices', 'ពិនិត្យតម្លៃ')}</button> : null}</div> : null}
                  {active.earlierReceipt ? <div role="status" className="px-3 py-2 text-xs text-amber-800 dark:text-amber-300"><Sentences text={t('pos_earlier_press_saved').replace('{number}', active.earlierReceipt)} /></div> : null}
                  <div className="flex items-center justify-between px-3 pt-2 pb-1">
                    <span className="text-xs text-gray-400 font-medium">
                      {(active.cart.length === 1 ? (t('pos_item_line') || '{count} item') : (t('pos_item_lines') || '{count} items')).replace('{count}', String(active.cart.length))}
                      <span aria-hidden="true"> · </span>
                      {(t('pos_total_quantity') || 'Total quantity: {quantity}').replace('{quantity}', cartTotalQuantity(active.cart).toLocaleString())}
                    </span>
                    <button onClick={() => { void askToEmptyOrder(active.id, 'clear') }} className="text-xs text-red-500 hover:underline">{t('clear_cart')}</button>
                  </div>
                  {active.cart.map(item => (
                    <CartItem key={item.cart_line_id || `${item.id}-${item.price_mode || 'selling'}-${item.branch_id || 'none'}`} item={item} branches={branches} t={t} moneyPrecisionVersion={moneyVersion} pricingQuote={(active.checkoutRequestId ? pendingPreview?.lines : pricedCart.quotes)?.get(getCartLineId(item))}
                      onQtyChange={updateQty} onQtyRefused={() => { quantityRefusedRef.current = 'quantity_must_be_positive' }} onPriceChange={updatePrice} onDiscountChange={updateDiscount}
                      onBranchChange={updateItemBranch} onToggleTierTag={toggleTierTag}
                      onRemove={id => patchActive({ cart: active.cart.filter(i => getCartLineId(i) !== id) })}
                      onShowDetails={() => { const p = productsById.get(Number(item.id)); if (p) setDetailProduct(p) }}
                      fmtUSD={fmtUSD} fmtKHR={fmtKHR} usdSymbol={usdSymbol} khrSymbol={khrSymbol}
                      showItemDiscount={showItemDiscountInCart}
                    />
                  ))}
                </>
              )}
            </div>
          </div>

          {/* Drag handle for the products/details split -- only in 'all'
              view, where both panes share the panel ('products'/'details'
              each fill it alone, so there's nothing to split). Drag up for
              more details, down for more products; double-click resets.
              touch-none so a touch-drag resizes instead of scrolling. */}
          {cartViewMode === 'all' ? (
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label={t('resize_cart_sections') || 'Drag to resize products and details'}
              title={t('resize_cart_sections_hint') || 'Drag up/down to resize · double-click to reset'}
              onMouseDown={(event) => { event.preventDefault(); startCartSplitResize(event.clientY) }}
              onTouchStart={(event) => { if (event.touches[0]) startCartSplitResize(event.touches[0].clientY) }}
              onDoubleClick={resetCartSplit}
              className={`group flex flex-shrink-0 cursor-row-resize touch-none items-center justify-center border-y border-gray-200 py-1 transition-colors dark:border-gray-700 ${cartSplitResizing ? 'bg-blue-100 dark:bg-blue-900/40' : 'bg-gray-50 hover:bg-blue-50 dark:bg-gray-900 dark:hover:bg-blue-950/30'}`}
            >
              <span className="h-1 w-10 rounded-full bg-gray-300 transition-colors group-hover:bg-blue-400 dark:bg-gray-600 dark:group-hover:bg-blue-500" aria-hidden="true" />
            </div>
          ) : null}

          {/* Summary + customer + delivery + discount + payment -- a
              second, separate scroll region. In 'all' view its height is the
              draggable products/details split (default 46%, adjusted by the
              handle above and remembered across sessions); in 'details' view
              it takes the full panel (the items list is hidden). */}
          <div
            className={`min-h-0 overflow-y-auto ${cartViewMode === 'details' ? 'flex-1' : 'flex-shrink-0'} ${cartViewMode === 'products' ? 'hidden' : ''}`}
            style={cartViewMode === 'all' ? { maxHeight: `${cartDetailsPct}%` } : undefined}
          >

            {/* Customer section (collapsible) */}
            <div ref={customerSectionRef} className="border-t border-gray-200 dark:border-gray-700">
              <div className="flex items-center justify-between px-3 py-2">
                <button className="flex-1 text-left flex items-center gap-2 text-xs font-medium text-gray-600 dark:text-gray-400" onClick={() => setShowCustomer(v => !v)}>
                  <span>{t('pos_customer')||t('customer')||'Customer'}</span>
                  {active.customer.name
                    ? <span className="text-blue-600 detail-scroll-text max-w-[120px]">{active.customer.name}</span>
                    : null}
                  <span className="ml-auto text-[10px] text-gray-400">{showCustomer ? t('hide') : t('show')}</span>
                </button>
                {canEditCustomer && active.customer.id ? (
                  <button type="button" onClick={() => setEditingCustomerId(active.customer.id ?? null)} className="ml-2 rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-blue-600 dark:hover:bg-gray-700" title={t('edit_customer') || 'Edit Customer'} aria-label={t('edit_customer') || 'Edit Customer'}>
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                ) : null}
                {canAddCustomer ? <button onClick={() => { resetQuickCustomerAddressPreset(); setCustomerGenderRefused(false); setShowAddCustomer(true) }} className="ml-2 text-xs text-blue-500 hover:text-blue-700 font-medium whitespace-nowrap">{t('add_new')||'+ New'}</button> : null}
              </div>
              {customerGoneHere ? <p role="status" className="px-3 pb-2 text-xs text-red-600 dark:text-red-400">{t('pos_customer_gone').replace('{name}', () => active.goneCustomer ?? '')}</p> : null}
              {showCustomer && (
                <div className="px-3 pb-3 space-y-2">
                  <div className="relative">
                    <label htmlFor="pos-customer-search" className="sr-only">{t('search_customer')}</label>
                    <input id="pos-customer-search" name="pos_customer_search" autoComplete="name" aria-invalid={customerGoneHere || undefined} className="input text-xs py-1.5 pr-8" placeholder={t('search_customer')} value={active.customerSearch || ''}
                      onChange={e => changeCustomerSearch(e.target.value)}
                      onFocus={() => setShowCustomerDrop(true)} />
                    {active.customerSearch && <button className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-red-500" onClick={clearCustomer}>{t('clear')||'Clear'}</button>}
                    {/* dvh follows the browser bars, not the on-screen keyboard, unless index.html sets interactive-widget; it does not, so this cap does not shrink when the keyboard opens. */}
                    {showCustomerDrop && customerSuggestions.length > 0 && (
                      <div className="absolute top-full left-0 right-0 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 rounded-lg shadow-lg z-20 max-h-[min(15rem,40dvh)] overflow-y-auto overscroll-contain mt-0.5">
                        {customerSuggestions.length >= POS_CUSTOMER_PAGE_SIZE && (
                          <div className="sticky top-0 border-b border-gray-100 bg-white px-3 py-1.5 text-[11px] text-gray-500 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-400"><Sentences text={t('pos_customer_list_capped').replace('{count}', String(POS_CUSTOMER_PAGE_SIZE))} /></div>
                        )}
                        {customerSuggestions.map(c => (
                          <button key={c.id} className="w-full text-left px-3 py-2 hover:bg-blue-50 dark:hover:bg-blue-900/20 text-xs" onClick={() => { void selectCustomer(c) }}>
                            <span className="font-medium text-gray-900 dark:text-white">{c.name}</span>
                            {c.phone && <span className="text-gray-400 ml-2">{c.phone}</span>}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  {active.customer.name && (
                    <div className="space-y-1.5">
                      {/* Option label badge shown when an option is selected */}
                      {active.customer._optionLabel && (
                        <div className="flex items-center gap-1.5">
                          <span className="badge-blue text-xs">{active.customer._optionLabel}</span>
                          {customerOptionsList.length > 1 && (
                            <button className="text-xs text-blue-500 hover:underline" onClick={() => setShowOptionPicker(true)}>change</button>
                          )}
                        </div>
                      )}
                      <div className="grid grid-cols-2 gap-1">
                        <label htmlFor="pos-customer-phone-inline" className="sr-only">{t('phone')}</label>
                        <input id="pos-customer-phone-inline" name="pos_customer_phone_inline" autoComplete="tel" className="input text-xs py-1" placeholder={t('phone')} value={active.customer.phone||''} onChange={e => patchActive({ customer: { ...active.customer, phone: e.target.value } })} />
                        <label htmlFor="pos-customer-address-inline" className="sr-only">{t('address')}</label>
                        <input id="pos-customer-address-inline" name="pos_customer_address_inline" autoComplete="street-address" className="input cursor-pointer text-xs py-1" placeholder={t('address')} value={active.customer.address||''} onChange={e => patchActive({ customer: { ...active.customer, address: e.target.value } })} onClick={() => setAddressPresetTarget('order')} aria-haspopup="dialog" />
                      </div>
                      {/* Option picker appears inline when a customer has multiple options */}
                      {showOptionPicker && customerOptionsList.length > 0 && (
                        <div className="border border-blue-200 dark:border-blue-700 rounded-xl overflow-hidden shadow-sm">
                          <div className="bg-blue-50 dark:bg-blue-900/30 px-3 py-1.5 flex items-center justify-between">
                            <span className="text-xs font-semibold text-blue-700 dark:text-blue-300">{t('choose_contact_option')||'Choose contact option'}</span>
                            <button className="text-xs text-gray-400 hover:text-gray-600" onClick={() => setShowOptionPicker(false)}>{t('close')||'Close'}</button>
                          </div>
                          {customerOptionsList.map((opt, i) => (
                            <button key={i} onClick={() => applyCustomerOption(opt)}
                              className="w-full text-left px-3 py-2 hover:bg-blue-50 dark:hover:bg-blue-900/20 border-t border-gray-100 dark:border-gray-700 first:border-t-0 text-xs transition-colors">
                              <div className="font-semibold text-gray-800 dark:text-gray-200">{opt.label || (t('option_n')||'Option {n}').replace('{n}', String(i + 1))}</div>
                              <div className="text-gray-500 dark:text-gray-400 flex flex-wrap gap-x-2 mt-0.5">
                                {opt.name    && <span>{t('name')}: {opt.name}</span>}
                                {opt.phone   && <span>{t('phone')}: {opt.phone}</span>}
                                {opt.address && <span>{t('address')}: {opt.address}</span>}
                              </div>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Discount + membership (directly under Customer -- Aug 28 order) */}
            <div className="border-t border-gray-200 dark:border-gray-700 px-3 pt-3 pb-2 space-y-3">

              {/* Order (user, Aug 28): Membership BEFORE store discount. */}
              <div>
                <div className="text-xs text-gray-500 font-medium">{posCopy('Membership discount', 'បញ្ចុះតម្លៃសមាជិក')}</div>
                <div className="mt-1 rounded-xl border border-emerald-200 bg-emerald-50/80 p-2.5">
                  {!active.customer?.membership_number ? (
                    // Y11: the explanation moves behind an InfoHint -- the
                    // line just cues the action, prose on tap only.
                    <div className="flex items-center gap-1 text-xs text-emerald-700">
                      {posCopy('Select a member to apply', 'ជ្រើសសមាជិកដើម្បីអនុវត្ត')}
                      <InfoHint
                        label={posCopy('About membership discount', 'អំពីបញ្ចុះតម្លៃសមាជិក')}
                        text={posCopy('Select a customer with a membership number to apply membership discount separately from store discount.', 'ជ្រើសអតិថិជនដែលមានលេខសមាជិក ដើម្បីអនុវត្តបញ្ចុះតម្លៃសមាជិកដោយឡែកពីបញ្ចុះតម្លៃហាង។')}
                      />
                    </div>
                  ) : membershipLoading ? (
                    <p className="text-xs text-emerald-700">{t('pos_membership_checking_points')}</p>
                  ) : membershipError ? (
                    <p role="alert" className="ui-error-field"><Sentences text={membershipError} /></p>
                  ) : (
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-emerald-800">{active.customer.membership_number}</span>
                        <span className="text-emerald-700">
                          {t('balance')}: {(membershipInfo?.points?.balance || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })} pts
                        </span>
                      </div>
                      <div className="grid grid-cols-[110px,1fr] gap-2">
                        <div>
                          <label htmlFor="pos-membership-redeem-units" className="mb-1 block text-[11px] font-medium text-emerald-700">{t('pos_membership_redeem_units')}</label>
                          <input id="pos-membership-redeem-units" name="pos_membership_redeem_units" className="input text-xs py-1" type="number" min="0" step="1" value={active.membershipRedeemUnits || ''} onChange={e => handleMembershipUnits(e.target.value)} />
                        </div>
                        <div className="rounded-lg bg-white/90 px-3 py-2 text-xs text-emerald-900">
                          <div>{t('pos_membership_one_unit')} = {redeemPointsStep} {t('points')} = {fmtUSD(redeemValueUsdStep)}</div>
                          <div className="mt-1">{t('pos_membership_available_units')}: {maxMembershipUnits}</div>
                          {maxMembershipUnits === 0 && (membershipInfo?.points?.balance || 0) >= redeemPointsStep ? (
                            <div className="mt-1 text-[11px] text-gray-500">
                              {posCopy('Membership points are turned off in Settings.', 'ពិន្ទុសមាជិកត្រូវបានបិទក្នុងការកំណត់។')}
                            </div>
                          ) : null}
                          <div className="mt-1">{posCopy('Membership discount', 'បញ្ចុះតម្លៃសមាជិក')}: {fmtUSD(membershipDiscUsd)} / {fmtKHR(membershipDiscKhr)}</div>
                        </div>
                      </div>
                      <div className="flex gap-2 text-xs">
                        <button className="text-emerald-700 hover:underline" onClick={() => handleMembershipUnits('0')}>{t('clear')}</button>
                        <span className="text-emerald-300">|</span>
                        <button className="text-emerald-700 hover:underline" onClick={() => handleMembershipUnits(String(maxMembershipUnits))}>{t('pos_membership_use_max')}</button>
                      </div>
                    </div>
                  )}
                </div>
                {active.customer?.id ? (
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-gray-500">{posCopy('Count loyalty points', 'គិតពិន្ទុសមាជិក')}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={loyaltyAccrual}
                      aria-label={posCopy('Count loyalty points', 'គិតពិន្ទុសមាជិក')}
                      disabled={!resolveOrderLoyaltyAccrual(undefined, settings.loyalty_points_enabled)}
                      onClick={() => patchActive({ loyaltyAccrual: !loyaltyAccrual })}
                      className="relative h-11 w-11 flex-shrink-0 rounded-full"
                    >
                      <span aria-hidden="true" className={`pointer-events-none absolute left-1 top-3 h-5 w-9 rounded-full transition-colors ${loyaltyAccrual ? 'bg-emerald-500' : 'bg-gray-300 dark:bg-gray-600'}`}>
                        <span className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform ${loyaltyAccrual ? 'translate-x-4' : 'translate-x-0'}`} />
                      </span>
                    </button>
                  </div>
                ) : null}
              </div>

              {/* Discount: label stacked above (user, Aug 28), and BELOW it
                  ONE row holding the %/$ toggle AND the amount input(s) --
                  the currency boxes used to wrap to their own row and were
                  oversized (user screenshot, Part 388). Both currencies sit
                  compact beside the toggle. */}
              <div>
                <label htmlFor="pos-discount-usd" className="block text-xs text-gray-500 font-medium">{t('discount')}</label>
                <div className="mt-1 flex items-center gap-1.5">
                  <div className="inline-flex flex-shrink-0 overflow-hidden rounded-lg border border-gray-200 text-sm font-medium dark:border-gray-600">
                    <button
                      type="button"
                      className={`min-w-[2.25rem] px-2.5 py-1 ${active.discountType === 'percent' ? 'bg-blue-600 text-white' : 'text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700'}`}
                      onClick={() => handleDiscountType('percent')}
                    >
                      %
                    </button>
                    <button
                      type="button"
                      className={`min-w-[2.25rem] border-l border-gray-200 px-2.5 py-1 dark:border-gray-600 ${active.discountType !== 'percent' ? 'bg-blue-600 text-white' : 'text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700'}`}
                      onClick={() => handleDiscountType('fixed')}
                    >
                      {usdSymbol}
                    </button>
                  </div>
                  {active.discountType === 'percent' ? (
                    <div className="relative w-20 flex-shrink-0">
                      <input id="pos-discount-usd" name="pos_discount_percent" className="input text-xs py-1 pr-6 w-full" type="number" min="0" max="100" step="any" placeholder="0" value={active.discountPercent} onChange={e => handleDiscountPercent(e.target.value)} autoComplete="off" />
                      <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-xs text-gray-400">%</span>
                    </div>
                  ) : (
                    <>
                      <div className="relative min-w-0 flex-1"><span className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400 text-xs pointer-events-none">{usdSymbol}</span><input id="pos-discount-usd" name="pos_discount_usd" className="input text-xs py-1 pl-5 w-full" type="number" step="any" placeholder="0.00" value={active.discountUsd} onChange={e => handleDiscountUsd(e.target.value)} autoComplete="off" /></div>
                      <div className="relative min-w-0 flex-1"><label htmlFor="pos-discount-khr" className="sr-only">{`${t('discount')} ${khrSymbol}`}</label><input id="pos-discount-khr" name="pos_discount_khr" className="input text-xs py-1 pr-5 w-full" type="number" step="any" placeholder="0" value={active.discountKhr ? Number(active.discountKhr).toFixed(0) : ''} onChange={e => handleDiscountKhr(e.target.value)} autoComplete="off" /><span className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 text-xs pointer-events-none">{khrSymbol}</span></div>
                    </>
                  )}
                </div>
              </div>

            </div>

            {/* Delivery section (collapsible with toggle) */}
            <div className="border-t border-gray-200 dark:border-gray-700">
              <div className="flex items-center justify-between px-3 py-2">
                <button className="flex-1 text-left flex items-center gap-2 text-xs font-medium text-gray-600 dark:text-gray-400" onClick={() => setShowDelivery(v => !v)}>
                  <span>{t('pos_delivery')||t('delivery_fees')||'Delivery'}</span>
                  {active.isDelivery && active.selectedDelivery?.name && <span className="text-orange-500 detail-scroll-text max-w-[80px]">{active.selectedDelivery.name}</span>}
                  {active.isDelivery && feeUsd > 0 && <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${active.deliveryFeePaidBy === DELIVERY_FEE_PAYER.CUSTOMER ? 'bg-orange-100 text-orange-700' : 'bg-blue-100 text-blue-700'}`}>{fmtUSD(feeUsd)}</span>}
                  <span className="ml-auto text-[10px] text-gray-400">{showDelivery ? t('hide') : t('show')}</span>
                </button>
                {/* Toggle switch */}
                <button type="button" role="switch" aria-checked={Boolean(active.isDelivery)} title={t('pos_delivery') || t('delivery_fees') || 'Delivery'} aria-label={t('pos_delivery') || t('delivery_fees') || 'Delivery'} onClick={() => { patchActive({ isDelivery: !active.isDelivery }); if (!active.isDelivery) setShowDelivery(true) }}
                  className={`relative ml-2 w-9 h-5 rounded-full transition-colors flex-shrink-0 ${active.isDelivery ? 'bg-orange-500' : 'bg-gray-300 dark:bg-gray-600'}`}>
                  <span className={`absolute top-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${active.isDelivery ? 'translate-x-4' : 'translate-x-0.5'}`} />
                </button>
              </div>

              {showDelivery && active.isDelivery && (
                <div className="px-3 pb-3 space-y-2">
                  {/* Rider search + fee share ONE row (user, Aug 28): the fee
                      is a small figure, so it rides beside the search instead
                      of owning a row. The standalone "= KHR" echo is gone --
                      the paid-by note below already shows USD (KHR). */}
                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className="text-xs text-gray-400">{t('rider_contact')||'Rider / Contact'}</span>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-gray-400">{t('delivery_fee')||'Delivery fee'}</span>
                        {canAddDeliveryContact ? <button onClick={() => setShowAddDelivery(true)} className="text-xs text-orange-500 hover:text-orange-700 font-medium">{t('add_new')||'+ New'}</button> : null}
                      </div>
                    </div>
                    <div className="flex items-start gap-2">
                      <div className="relative min-w-0 flex-1">
                        <label htmlFor="pos-delivery-search" className="sr-only">{t('search')}</label>
                        <input id="pos-delivery-search" name="pos_delivery_search" autoComplete="name" className="input text-xs py-1.5 pr-8" placeholder={`${t('search')}...`} value={active.deliverySearch || ''}
                          onChange={e => { patchActive({ deliverySearch: e.target.value }); setShowDeliveryDrop(true) }}
                          onFocus={() => setShowDeliveryDrop(true)} />
                        {active.deliverySearch && <button className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-red-500" onClick={clearDelivery}>{t('clear')||'Clear'}</button>}
                        {showDeliveryDrop && deliverySuggestions.length > 0 && (
                          <div className="absolute top-full left-0 right-0 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 rounded-lg shadow-lg z-20 max-h-32 overflow-auto mt-0.5">
                            {deliverySuggestions.map(d => (
                              <button key={d.id} className="w-full text-left px-3 py-2 hover:bg-orange-50 dark:hover:bg-orange-900/20 text-xs" onClick={() => selectDelivery(d)}>
                                <span className="font-medium text-gray-900 dark:text-white">{d.name}</span>
                                {d.phone && <span className="text-gray-400 ml-2">{d.phone}</span>}
                                {d.area  && <span className="text-orange-500 ml-2 text-[10px]">{d.area}</span>}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="relative w-24 flex-shrink-0">
                        <label htmlFor="pos-delivery-fee-usd" className="sr-only">{t('delivery_fee')||'Delivery fee'}</label>
                        <span className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400 text-xs pointer-events-none">{usdSymbol}</span>
                        <input id="pos-delivery-fee-usd" name="pos_delivery_fee_usd" className="input text-xs py-1.5 pl-5 w-full" type="number" step="any" placeholder="0.00" value={active.deliveryFeeUsd} onChange={e => patchActive({ deliveryFeeUsd: e.target.value })} autoComplete="off" />
                      </div>
                    </div>
                    {deliveryContacts.length === 0 && (
                      <p className="text-xs text-gray-400 mt-1">{t('no_contacts_yet')||'No contacts yet.'} {canAddDeliveryContact ? <button className="text-orange-500 underline" onClick={() => setShowAddDelivery(true)}>{t('add_one')||'Add one'}</button> : null}</p>
                    )}
                  </div>

                  {/* Who pays + the actual courier cost, one row. The cost
                      input (P6) is what WE pay the driver -- staff-only,
                      stored on the sale, never printed on the receipt. */}
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-gray-400">{t('fee_paid_by')||'Fee paid by'}</span>
                      <div className="flex items-center gap-2">
                        <div className="flex overflow-hidden rounded-lg border border-gray-200 text-xs dark:border-gray-600">
                          <button onClick={() => patchActive({ deliveryFeePaidBy: DELIVERY_FEE_PAYER.CUSTOMER })} className={`px-3 py-1.5 font-medium transition-colors ${active.deliveryFeePaidBy === DELIVERY_FEE_PAYER.CUSTOMER ? 'bg-orange-500 text-white' : 'text-gray-500 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>{t('fee_by_customer')||'Customer'}</button>
                          <button onClick={() => patchActive({ deliveryFeePaidBy: DELIVERY_FEE_PAYER.STORE })}    className={`border-l border-gray-200 px-3 py-1.5 font-medium transition-colors dark:border-gray-600 ${active.deliveryFeePaidBy === DELIVERY_FEE_PAYER.STORE    ? 'bg-blue-600 text-white'   : 'text-gray-500 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>{t('fee_by_store')||'Store'}</button>
                        </div>
                        <div className="relative w-20 flex-shrink-0">
                          <label htmlFor="pos-delivery-actual-cost" className="sr-only">{t('delivery_actual_cost')||'Actual delivery cost'}</label>
                          <span className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400 text-xs pointer-events-none">{usdSymbol}</span>
                          <input id="pos-delivery-actual-cost" name="pos_delivery_actual_cost" className="input text-xs py-1.5 pl-5 w-full" type="number" step="any" min="0" placeholder={t('cost_short')||'Cost'} title={t('delivery_actual_cost_hint')||'What the driver is paid (staff-only, not on the receipt)'} value={active.deliveryActualCostUsd} onChange={e => patchActive({ deliveryActualCostUsd: e.target.value })} autoComplete="off" />
                        </div>
                      </div>
                    </div>
                    {feeUsd > 0 && (
                      <p className={`text-xs mt-1 px-2 py-1 rounded-lg ${active.deliveryFeePaidBy === DELIVERY_FEE_PAYER.CUSTOMER ? 'bg-orange-50 dark:bg-orange-900/20 text-orange-700 dark:text-orange-300' : 'bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300'}`}>
                        {active.deliveryFeePaidBy === DELIVERY_FEE_PAYER.CUSTOMER
                          ? `${fmtUSD(feeUsd)} (${fmtKHR(feeKhr)}) ${t('added_to_total')||'added to total'}`
                          : `${fmtUSD(feeUsd)} (${fmtKHR(feeKhr)}) ${t('absorbed_by_store')||'absorbed by store'}`}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Order summary + payment */}
            <div className="border-t border-gray-200 dark:border-gray-700 px-3 pt-3 pb-2 space-y-3">
              {/* Order summary */}
              <div className="bg-gray-50 dark:bg-gray-700/50 rounded-xl p-2.5 space-y-1 text-xs">
                {moneyVersion === 1 && v1Basket.error && active.cart.length > 0 ? <div role="alert" className="ui-error"><Sentences text={pricingRefusalText(v1Basket.error)} /></div> : null}
                <div className="flex justify-between text-gray-500"><span>{t('subtotal')}</span><span>{fmtUSD(subtotalUsd)}</span></div>
                {discUsd > 0 && <div className="flex justify-between text-red-500"><span>{t('discount')}</span><span>-{fmtUSD(discUsd)}</span></div>}
                {membershipDiscUsd > 0 && <div className="flex justify-between text-emerald-600"><span>{posCopy('Membership discount', 'បញ្ចុះតម្លៃសមាជិក')}</span><span>-{fmtUSD(membershipDiscUsd)}</span></div>}
                {taxRate > 0  && <div className="flex justify-between text-gray-500"><span>{t('tax')} ({settings.tax_rate}%)</span><span>{fmtUSD(taxUsd)}</span></div>}
                {active.isDelivery && feeUsd > 0 && (
                  <div className={`flex justify-between ${active.deliveryFeePaidBy === DELIVERY_FEE_PAYER.CUSTOMER ? 'text-orange-600' : 'text-blue-500'}`}>
                    <span>{t('pos_delivery')||'Delivery'}{active.deliveryFeePaidBy === DELIVERY_FEE_PAYER.STORE ? ' ('+( t('store_pays')||'store pays')+')' : ''}</span>
                    <span>{active.deliveryFeePaidBy === DELIVERY_FEE_PAYER.CUSTOMER ? `+${fmtUSD(feeUsd)}` : `${fmtUSD(feeUsd)} included`}</span>
                  </div>
                )}
                {basketRounding && basketRounding.roundingAdjustment4 !== 0 ? <div className="flex justify-between text-gray-500"><span>{t('money_rounding_adjustment')}</span><span>{basketRounding.roundingAdjustment4 < 0 ? '-' : '+'}{fmtUSD(Math.abs(roundMoney2(basketRounding.roundingAdjustment4)))}</span></div> : null}
                <div className="flex justify-between font-bold text-gray-900 dark:text-white text-sm border-t border-gray-200 dark:border-gray-600 pt-1.5 mt-1">
                  <span>{t('total')}</span>
                  {/* One row (user, Aug 28): USD with the KHR beside it, not stacked. */}
                  <span className="text-right">
                    {moneyVersion === 1 && v1Basket.error ? '—' : <>{fmtUSD(totalUsd)} <span className="text-xs font-normal text-gray-400">({fmtKHR(totalKhr)})</span></>}
                  </span>
                </div>
                {/* Physical-cash figure: rounded up to 100៛ for a non-cash
                    delivery only (see rielRounding). Display-only -- the saved
                    sale and receipt keep the exact total above. */}
                {cashCollectKhr !== totalKhr && (
                  <div className="mt-0.5 flex items-center justify-between text-[11px] text-gray-500 dark:text-gray-400">
                    <span className="inline-flex items-center gap-1">
                      {t('pos_cash_collect') || 'Collect (cash)'}
                      <InfoHint text={t('pos_cash_round_hint') || 'Physical cash in whole 100៛ notes. The saved sale and the printed receipt keep the exact amount.'} label={t('pos_cash_collect') || 'Collect (cash)'} />
                    </span>
                    <span>{fmtKHR(cashCollectKhr)}</span>
                  </div>
                )}
              </div>

              {/* Payment method */}
              <fieldset disabled={Boolean(active.checkoutRequestId)} className="min-w-0 disabled:opacity-70" data-pos-payment>
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs text-gray-500 font-medium">{t('payment_methods') || 'Payment methods'}</div>
                  <button type="button" className="whitespace-nowrap text-xs text-blue-600 hover:underline" onClick={addPaymentDetail}>+ {t('add_payment_method') || 'Add payment method'}</button>
                </div>
                <datalist id="pos-payment-method-options">
                  {posPaymentMethods.map((method) => <option key={method} value={method} />)}
                </datalist>
                <div className="mt-1.5 space-y-1.5">
                  {/* Method column narrowed (a method name is short); the
                      amount inputs take the freed room (user, Aug 28). */}
                  {activePaymentDetails.map((detail, index) => (
                    // Inputs minimized further (user screenshot, Part 388):
                    // shorter boxes (py-1), narrower method column -- the
                    // whole row stays ONE line.
                    <div key={detail.id} className="grid grid-cols-[minmax(0,5.5rem)_minmax(0,1fr)_minmax(0,1fr)_auto] gap-1">
                      <input
                        aria-label={`${t('payment_method') || 'Payment method'} ${index + 1}`}
                        className="input min-w-0 py-1 text-xs"
                        list="pos-payment-method-options"
                        value={detail.method}
                        onChange={(event) => updatePaymentDetail(detail.id, { method: event.target.value })}
                        placeholder={t('payment_method_placeholder') || 'Payment method'}
                        autoComplete="off"
                      />
                      <div className="relative"><span className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400 text-xs pointer-events-none">{usdSymbol}</span><input aria-label={`${t('amount_paid') || 'Amount paid'} USD ${index + 1}`} className="input w-full py-1 pl-5 text-xs" type="number" step="any" placeholder="0.00" value={detail.usd} onChange={(event) => updatePaymentDetail(detail.id, { usd: event.target.value })} autoComplete="off" /></div>
                      <div className="relative"><input aria-label={`${t('amount_paid') || 'Amount paid'} KHR ${index + 1}`} aria-invalid={rielCashInvalidIds.has(detail.id) || undefined} className="input w-full py-1 pr-5 text-xs" type="number" step="any" placeholder="0" value={detail.khr} onChange={(event) => updatePaymentDetail(detail.id, { khr: event.target.value })} autoComplete="off" /><span className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 text-xs pointer-events-none">{khrSymbol}</span></div>
                      {/* Compact button, LEGIBLE icon — it was an h-8 box
                          drawing a text-xs '×' (huge button, tiny icon). */}
                      <button type="button" className="flex h-7 w-7 items-center justify-center self-center rounded text-lg leading-none text-red-500 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-red-900/20" disabled={activePaymentDetails.length === 1} onClick={() => updatePaymentDetails((details) => details.filter((entry) => entry.id !== detail.id))} aria-label={`${t('remove') || 'Remove'} ${detail.method || index + 1}`}>×</button>
                      {rielCashInvalidIds.has(detail.id) ? <p className="ui-error-field col-span-4 text-right" role="alert" data-riel-cash-error>{t('riel_cash_not_hundreds')}</p> : null}
                    </div>
                  ))}
                </div>
                <div className="flex gap-2 mt-1">
                  <button className="text-xs text-blue-500 hover:underline" onClick={() => setExactDue('usd')}>{t('pos_exact_amount')} {usdSymbol}</button>
                  <span className="text-gray-300">|</span>
                  <button className="text-xs text-blue-500 hover:underline" onClick={() => setExactDue('khr')}>{t('pos_exact_amount')} {khrSymbol}</button>
                </div>
                {(paidUsdNum > 0 || paidKhrNum > 0) && (
                  <div className={`mt-1.5 p-2 rounded-lg text-xs ${posTenderCovers ? 'bg-green-50 dark:bg-green-900/20' : 'bg-red-50 dark:bg-red-900/20'}`}>
                    {/* Short only when the tender does not cover the sale: a
                        tender inside the half-cent band is a full payment
                        with no change, never "$0.00 short". */}
                    {posTenderCovers ? (
                      // Y12: record the ACTUAL change handed back, per currency
                      // -- prefilled/placeholdered from the computed change, but
                      // editable because change is often given in a different
                      // currency than the payment. Empty fields = use computed.
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-gray-600 dark:text-gray-400">{t('change_given') || 'Change given'}:</span>
                          <button
                            type="button"
                            className="text-[11px] text-blue-500 hover:underline"
                            onClick={() => patchActive({ changeGivenUsd: changeUsd > 0 ? changeUsd.toFixed(2) : '', changeGivenKhr: '', changeIsActual: false })}
                            title={t('use_computed_change_hint') || 'Fill USD with the full computed change'}
                          >
                            {t('use_computed') || 'Use computed'}: {fmtUSD(Math.max(0, changeUsd))}{changeKhr > 1 ? ` / ${fmtKHR(changeKhr)}` : ''}
                          </button>
                        </div>
                        {/* Physical-cash change: rounded DOWN to 100៛ (the shop
                            keeps the sub-100៛ remainder). Display-only -- the
                            saved/printed change stays exact unless the cashier
                            types a figure below. */}
                        {cashChangeKhr > 0 && (
                          <div className="flex items-center justify-between text-[11px] text-gray-500 dark:text-gray-400">
                            <span className="inline-flex items-center gap-1">
                              {t('pos_cash_change') || 'Change (cash)'}
                              <InfoHint text={t('pos_cash_round_hint') || 'Physical cash in whole 100៛ notes. The saved sale and the printed receipt keep the exact amount.'} label={t('pos_cash_change') || 'Change (cash)'} />
                            </span>
                            <span>{fmtKHR(cashChangeKhr)}</span>
                          </div>
                        )}
                        <div className="grid grid-cols-2 gap-1.5">
                          <div className="relative">
                            <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-gray-400">{usdSymbol}</span>
                            <input
                              id="pos-change-given-usd"
                              name="pos_change_given_usd"
                              className="input py-1 pl-5 text-xs"
                              inputMode="decimal"
                              placeholder={changeUsd > 0 ? changeUsd.toFixed(2) : '0.00'}
                              value={active.changeGivenUsd}
                              onChange={e => patchActive({ changeGivenUsd: e.target.value, changeIsActual: true })}
                              onBlur={leaveChangeBox}
                              aria-invalid={changeProblemShown || undefined}
                              autoComplete="off"
                            />
                          </div>
                          <div className="relative">
                            <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-gray-400">{khrSymbol}</span>
                            <input
                              id="pos-change-given-khr"
                              name="pos_change_given_khr"
                              className="input py-1 pl-5 text-xs"
                              inputMode="numeric"
                              placeholder="0"
                              value={active.changeGivenKhr}
                              onChange={e => patchActive({ changeGivenKhr: e.target.value, changeIsActual: true })}
                              onBlur={leaveChangeBox}
                              aria-invalid={changeProblemShown || undefined}
                              autoComplete="off"
                            />
                          </div>
                        </div>
                        {changeProblemShown ? <p className="ui-error-field" role="alert" data-change-error>{changeProblem}</p> : null}
                      </div>
                    ) : (
                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">{t('change')}:</span>
                        <div className="text-right font-bold text-red-600">{fmtUSD(Math.abs(changeUsd))} {t('short') || 'short'}</div>
                      </div>
                    )}
                  </div>
                )}
              </fieldset>

            </div>{/* end scroll area content */}
          </div>{/* end summary/payment scroll region */}

          {/* Checkout button pinned at the bottom */}
          <div className="flex-shrink-0 px-3 py-2.5 border-t border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
            {/* Z9: the stock consequence of each status lives behind an
                InfoHint, not inline prose -- the button just says Complete
                Sale (the status is chosen in the picker it opens). */}
            <div className="mb-1.5 flex items-center justify-center gap-1 text-[11px] text-gray-400">
              {t('status_stock_effect_cue') || 'Stock effect by status'}
              <InfoHint
                label={t('status_stock_effect_label') || 'What each sale status does to stock'}
                text={[
                  `${getPosStatusLabel('completed', t)}: ${t('pos_status_completed_desc') || 'Payment received - stock deducted now'}`,
                  // Both language packs and this fallback say "stock deducted";
                  // the unpaid order is already out of sellable stock.
                  `${getPosStatusLabel('awaiting_payment', t)}: ${t('pos_status_awaiting_payment_desc') || 'Not Paid - stock deducted'}`,
                  `${getPosStatusLabel('awaiting_delivery', t)}: ${t('pos_status_awaiting_delivery_desc') || 'Paid, not yet delivered - stock deducted'}`,
                ].join('\n\n')}
              />
            </div>
            {discountApproval.line}
            <CashShiftNote gate={posCashGate} state={posShift.state} branchId={primaryBranchFilterId} branchName={primaryBranchName} canOpenHere={false} className="mb-1.5 max-md:ml-8" />
            {/* A mouse leaves the quantity box before its click arrives. The box stays open until the click, which can then tell whether the number was taken. */}
            <button ref={completeSaleRef} className="btn-success w-full py-3 text-sm font-bold" onClick={openStatusPicker} onMouseDown={(event) => { if (document.activeElement?.hasAttribute('data-pos-quantity')) event.preventDefault() }} disabled={loading || showStatusPicker || active.cart.length === 0 || savingBlocked} aria-describedby={savingBlocked ? 'pos-saving-blocked' : undefined}>
              {loading ? t('loading') : (t('complete_sale') || 'Complete Sale')}
            </button>
            {savingBlocked ? <SavingBlockedNote id="pos-saving-blocked" text={savingBlockedText} className="mt-1.5" textClassName="text-center" /> : null}
          </div>

        </div>{/* end cart panel */}
      </div>{/* end two-panel layout */}

          {/* Sale status picker shown when Done is tapped */}
      {showStatusPicker && (
        <div className="modal-viewport-safe fixed inset-0 bg-black/60 z-50 flex items-end sm:items-center justify-center">
          <KeyboardRoom />
          {/* A low screen or a long notice: the choices scroll, the head with Close stays. */}
          <div className="modal-panel-safe flex flex-col bg-white dark:bg-gray-800 rounded-2xl shadow-2xl w-full sm:max-w-sm fade-in">
            <div className="flex flex-shrink-0 items-center justify-between p-4 border-b border-gray-200 dark:border-gray-700">
              <h3 className="font-bold text-gray-900 dark:text-white">{t('record_sale_as')||'Record Sale As'}</h3>
              <button onClick={closeStatusPicker} disabled={loading} className="text-gray-400 hover:text-gray-600 text-sm leading-none w-8 h-8 flex items-center justify-center disabled:opacity-50 disabled:cursor-not-allowed">{t('close')||'Close'}</button>
            </div>
            <div className="modal-scroll p-4 space-y-2">
              <p className="text-xs text-gray-500 dark:text-gray-400 mb-3"><Sentences text={t('pos_status_choose_desc')||'Choose how this sale is being processed. This will appear in Sales history.'} /></p>
              {savingBlocked ? <SavingBlockedNote text={savingBlockedText} className="mb-3" /> : null}
              <CashShiftNote gate={posCashGate} state={posShift.state} branchId={primaryBranchFilterId} branchName={primaryBranchName} canOpenHere={false} className="mb-3" />
              {([
                ['completed',         getPosStatusLabel('completed',         t), t('pos_status_completed_desc')||'Payment received - stock deducted now'],
                ['awaiting_payment',  getPosStatusLabel('awaiting_payment',  t), t('pos_status_awaiting_payment_desc')||'Not Paid - stock deducted'],
                ['awaiting_delivery', getPosStatusLabel('awaiting_delivery', t), t('pos_status_awaiting_delivery_desc')||'Paid, not yet delivered - stock deducted'],
              ] as const).map(([status, label, desc]) => {
                // S4-41: an option the tender rules out stays visible, greyed,
                // under its own name with the reason: Not Paid once the tender
                // already covers the sale (it would be recorded as paid), a
                // paid status while the tender is short. Relabelling Not Paid
                // as the status it resolves to listed "Completed" twice. Only
                // the name fades; the reason stays in the warning colours at
                // full strength (a whole-button fade left it near 1.5:1 on a
                // phone), as the greyed warehouse pill's notice does.
                const resolved = resolvePosSaleStatus(status)
                const paidInFull = resolved !== status
                const shiftBlocked = posCashGate.kind === 'block'
                const unavailable = paidInFull || shiftBlocked || (status !== 'awaiting_payment' && !posTenderCovers)
                return (
                <button key={status}
                  onClick={() => { if (posCashGate.kind === 'block') return notify(cashShiftNoteText(posCashGate, 'in', t), 'error'); closeStatusPicker(); void checkoutAfterQuestion(status, statusPickerFor) }}
                  disabled={loading || unavailable || savingBlocked}
                  data-pos-status-option={status}
                  data-pos-status-records={resolved}
                  className="w-full p-3 rounded-xl border-2 border-gray-200 dark:border-gray-600 enabled:hover:border-blue-400 dark:enabled:hover:border-blue-500 enabled:hover:bg-blue-50 dark:enabled:hover:bg-blue-900/20 text-left transition-colors disabled:bg-gray-50 dark:disabled:bg-gray-900/40 disabled:cursor-not-allowed">
                  <div className={`font-semibold text-sm ${unavailable ? 'text-gray-400 dark:text-gray-500' : 'text-gray-800 dark:text-gray-200'}`}>{label}</div>
                  <div className={`text-xs mt-0.5 ${unavailable ? 'font-medium text-amber-700 dark:text-amber-300' : 'text-gray-400'}`}>{paidInFull
                    ? (t('pos_status_paid_resolved_desc') || 'This sale is already paid in full, so it cannot be recorded as Not Paid.')
                    : posCashGate.kind === 'block' ? cashShiftNoteText(posCashGate, 'in', t)
                    : unavailable ? (t('insufficient_amount') || 'Amount paid is less than total') : desc}</div>
                </button>
                )
              })}
            </div>
          </div>
        </div>
      )}

      {showAddCustomer || showAddDelivery ? (
        <Suspense fallback={null}>
          <POSQuickAddModals
            closeAddCustomerModal={closeAddCustomerModal}
            closeAddDeliveryModal={closeAddDeliveryModal}
            customerDuplicateCheck={customerDuplicateCheck}
            customerGenderError={customerGenderRefused && newCustomerForm.gender === undefined ? (t('gender_required') || 'Choose a gender') : ''}
            deliveryDuplicateCheck={deliveryDuplicateCheck}
            handleAddCustomer={handleAddCustomer}
            handleAddDelivery={handleAddDelivery}
            handleCreateSeparateCustomer={handleCreateSeparateCustomer}
            handleCreateSeparateDelivery={handleCreateSeparateDelivery}
            handleUseExistingCustomer={handleUseExistingCustomer}
            handleUseExistingDelivery={handleUseExistingDelivery}
            onOpenCustomerAddressPresets={() => setAddressPresetTarget('quick-customer')}
            clearCustomerDuplicateCheck={() => setCustomerDuplicateCheck(null)}
            clearDeliveryDuplicateCheck={() => setDeliveryDuplicateCheck(null)}
            newCustomerForm={newCustomerForm}
            newDeliveryForm={newDeliveryForm}
            savingBlockedText={savingBlocked ? savingBlockedText : ''}
            savingCustomer={savingCustomer}
            savingDelivery={savingDelivery}
            setNewCustomerForm={setNewCustomerForm}
            setNewDeliveryForm={setNewDeliveryForm}
            showAddCustomer={showAddCustomer}
            showAddDelivery={showAddDelivery}
            t={t}
          />
        </Suspense>
      ) : null}

      {editingCustomerId != null ? (
        <Suspense fallback={null}>
          <CustomerSourceModal
            customerId={editingCustomerId}
            source={{ kind: 'pos' }}
            t={t}
            notify={notify}
            onSaved={({ record }) => applyEditedCustomer(record)}
            onUseExisting={async (match) => { setEditingCustomerId(null); await handleUseExistingCustomer(match) }}
            onClose={() => setEditingCustomerId(null)}
          />
        </Suspense>
      ) : null}

      {isActive && addressPresetTarget ? (
        <Suspense fallback={null}>
          <AddressPresetPicker
            actorKey={captureActorReadScope('pos:address-presets').authority}
            currentAddress={addressPresetTarget === 'quick-customer' ? newCustomerForm.address : (active.customer.address || '')}
            previousSuffix={addressPresetTarget === 'quick-customer' ? quickCustomerAddressSuffixRef.current : (appliedAddressSuffixRef.current[String(active.id)] || '')}
            onApply={({ address, suffix }) => {
              if (addressPresetTarget === 'quick-customer') {
                quickCustomerAddressSuffixRef.current = suffix
                setNewCustomerForm((form) => ({ ...form, address }))
              } else {
                appliedAddressSuffixRef.current[String(active.id)] = suffix
                patchActive({ customer: { ...active.customer, address } })
              }
            }}
            onClose={() => setAddressPresetTarget(null)}
            t={t}
          />
        </Suspense>
      ) : null}

      {/* Opening-cash prompt (S4R4-5). Mounted last so it overlays the till,
          and non-dismissible: the owner's rule is that the first use of POS
          each day keeps prompting until the drawer float is registered. */}
      <ShiftGate branchId={primaryBranchFilterId} branchName={primaryBranchName} active={isActive}
        // N7: the retired-branch notice's "Switch to <successor>" -- the same
        // persisted till branch the filter writes, set exactly (not toggled).
        onSwitchBranch={(id) => { const next = String(id); writePosStorage('session', 'pos_branch', next); setBranchFilter(next); window.dispatchEvent(new Event(SHIFT_BRANCH_CHANGED_EVENT)) }} />

      {/* Product detail bottom-sheet */}
      {detailProduct ? (
        <Suspense fallback={null}>
          <ProductDetailSheet
            posPresentation
            product={detailProduct}
            scanQuery={debouncedProductSearch}
            promotionRules={promotionRules}
            exchangeRate={exchangeRate}
            t={t}
            fmtUSD={fmtUSD}
            fmtKHR={fmtKHR}
            asNumber={asNumber}
            posCopy={posCopy}
            activeBranchId={primaryBranchFilterId ?? pickBestBranchId(detailProduct)}
            getDisplayStock={getDisplayStock}
            getPrimaryProductImage={getPrimaryProductImage}
            getVariantChoices={getVariantChoices}
            hasVariantChoices={hasVariantChoices}
            onAddToCart={addToCart}
            onClose={() => setDetailProduct(null)}
            onOpenImageLightbox={openImageLightbox}
          />
        </Suspense>
      ) : null}

      {/* Receipt overlay shown after each completed sale */}
      {/*   Displayed on top of the POS so other orders remain intact.
           Gated on isActive: these overlays portal to <body>, so without the
           gate a receipt left open kept covering EVERY page after switching
           away from POS (the Aug-30 "various buttons are being blocked"
           report -- the Sales page was unclickable under a stale receipt
           backdrop). The queue itself is kept, so returning to POS shows the
           receipt again. */}
      {isActive && (imageLightbox || receiptQueue.length > 0) ? (
        <Suspense fallback={null}>
          {imageLightbox && imageLightbox.images?.length ? (
            <ImageGalleryLightbox
              open={!!(imageLightbox && imageLightbox.images?.length)}
              title={imageLightbox?.title || t('products')}
              images={imageLightbox?.images || []}
              index={imageLightbox?.index || 0}
              onClose={() => setImageLightbox(null)}
              onIndexChange={(index) => setImageLightbox((current) => (current ? { ...current, index } : current))}
              labels={{
                prev: t('prevImage'),
                next: t('nextImage'),
                imageCount: t('imageCount'),
                dotsLabel: t('dotsLabel'),
                close: t('close') || 'Close',
                zoomIn: t('zoom_in'),
                zoomOut: t('zoom_out'),
              }}
            />
          ) : null}
          {receiptQueue.length > 0 ? (
            <div role="dialog" aria-modal="true" aria-label={t('receipt')} className="fixed inset-0 bg-black/70 z-[210] flex items-center justify-center p-4">{/* above the red bar of an unanswered save (200, App.tsx) */}
              <div className="relative w-full max-w-md max-h-modal-90 flex flex-col bg-white dark:bg-gray-800 rounded-2xl overflow-hidden shadow-2xl">
                {receiptQueue.length > 1 && (
                  <div className="flex-shrink-0 bg-blue-600 text-white text-xs text-center py-1 px-3">{t('pos_receipts_waiting').replace('{count}', String(receiptQueue.length))}</div>
                )}
                {receiptQueue[0].till_note ? (
                  <div role="status" className="flex-shrink-0 border-b border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-900/30 dark:text-amber-200"><Sentences text={String(receiptQueue[0].till_note)} /></div>
                ) : null}
                <Receipt
                  sale={receiptQueue[0]}
                  settings={settings}
                  onClose={() => setReceiptQueue(q => q.slice(1))}
                />
              </div>
            </div>
          ) : null}
        </Suspense>
      ) : null}

      {discountApproval.window}
      {confirmDialog}
    </div>
  )
}
