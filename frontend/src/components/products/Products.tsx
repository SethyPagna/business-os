import Sentences from '../shared/Sentences.tsx'
import type { MergeCostReview } from '../../api/productWriteTransport.ts'
import { loadErrorClass } from '../../api/readBudgetShed.ts'
import { priceText, shownPrice } from '../../utils/pricing.ts'
import { createClientRequestId } from '../../api/requestIds.ts'
import ProductNameRail from '../shared/ProductNameRail'
import { localizeBranchRuleError } from '../../api/branchRuleErrors.ts'
import { canViewAcquisitionCosts, canEditAcquisitionCosts, omitUnauthorizedCatalogCosts } from '../../utils/acquisitionCostAccess.ts'
import { canViewSupplier } from '../../utils/supplierAccess.ts'
// Products
// Main Products page; all sub-modals are imported from sibling files.

import { Suspense, memo, useState, useEffect, useCallback, useMemo, useRef } from 'react'
import type { ReactNode, MouseEvent as ReactMouseEvent } from 'react'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { listCatalogPriceAttempts, prepareCatalogPriceAttempt, readCatalogPriceAttempt, settleCatalogPriceAttempt, type CatalogPriceAttempt } from '../../utils/productBulkPriceAttempt.ts'
import { todayStr } from '../../utils/dateHelpers.ts'
import MoreVertical from 'lucide-react/dist/esm/icons/more-vertical.js'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import ImagePlus from 'lucide-react/dist/esm/icons/image-plus.js'
import Boxes from 'lucide-react/dist/esm/icons/boxes.js'
import { isBrokenLocalizedString, useApp, useLowStockConfig, useSync } from '../../AppContext'
import { getHubDestinations, useHubSection } from '../shared/hubNavigation.ts'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import { useLayeredSectionNav } from '../../utils/sectionNavPreference.ts'
import AlphaIndexRail from '../shared/AlphaIndexRail'
import FilterMenu from '../shared/FilterMenu'
import InfoHint from '../shared/InfoHint'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { useStockKindNoteDialog } from '../inventory/useStockKindNoteDialog.tsx'
import { stockKindNoteWire, type StockKindNoteValue } from '../../utils/stockKindNote.ts'
import PortalMenu from '../shared/PortalMenu'
import AppSelect from '../shared/AppSelect'
import SuggestionTextInput from '../shared/SuggestionTextInput.tsx'
import SearchInput from '../shared/SearchInput'
import ScanSearchButton from '../shared/ScanSearchButton'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import { useScannedQuery } from '../shared/useScannedQuery.ts'
import { findScanHit } from '../../utils/scanExactHit.ts'
import { classifyScanMiss } from '../../utils/scanMiss.ts'
import PaginationControls, { PAGE_SIZE_OPTIONS, DEFAULT_PAGE_SIZE, TopPager } from '../shared/PaginationControls'
import { ProductImg, ProductImagePlaceholder } from './shared/primitives'
import ProductsListSurface, { PINNED_BG, PINNED_BG_SELECTED, PINNED_CELL, ROW_TEXT_GUTTER, pinnedLeft } from './surfaces/ProductsListSurface'
import ColumnChooser from '../shared/ColumnChooser.tsx'
import { useColumnPreferences } from '../shared/useColumnPreferences.ts'
import {
  buildStockCellModel,
  isProductColumnLocked,
  productChooserColumns,
  productColumnsFor,
  productColumnsSurfaceKey,
  visibleProductColumns,
  type ProductColumn,
} from './config/productTableColumns.ts'
import { canChangeProductPrices } from '../../utils/productMergePriceAccess.ts'
import { canChangeProductSupplier } from '../../utils/productSupplierAccess.ts'
import { soleActiveBranch } from '../../utils/branchCollapse.ts'
import { fmtDate } from '../../utils/formatters.ts'
import { TaggedStockActionModal, TaggedStockDesktopRow, TaggedStockMobileCard } from './TaggedStockRows.tsx'
import type { TaggedStockAction, TaggedStockRow } from './TaggedStockRows.tsx'
import { getTaggedLots } from '../../api/damagedLotsTransport.ts'
import { describeTaggedLotsLoadFailure } from '../../utils/taggedLotsLoadFailure.ts'
import StockInSessionsSection from './StockInSessionsSection.tsx'
import MergeDuplicatesReviewModal from './MergeDuplicatesReviewModal'
import type { MergeDuplicatesRecoveryNotice } from './MergeDuplicatesReviewModal'
import { validateMergeDuplicatesPreviewResponse } from './mergeDuplicatesPreviewResponse.ts'
import type { ValidatedLeadingZeroMergeManifest } from './mergeDuplicatesPreviewResponse.ts'
import type { LeadingZeroMergeManifest } from '../../api/productWriteTransport.ts'
import ZeroQuantityCleanupModal from './ZeroQuantityCleanupModal'
import type { ZeroQuantityCandidate } from './ZeroQuantityCleanupModal'
import WireImagesReviewModal from './WireImagesReviewModal'
import type { WireImageChange, WireImagesPreview } from './WireImagesReviewModal'
import DeleteConfirmModal from './DeleteConfirmModal'
import { summarizeDeleteImpact } from '../../utils/deleteImpactSummary'
import ProductsHeaderActions from './surfaces/HeaderActions'
import { useCopyFloat } from '../shared/CopyFloat.tsx'
import EntityLink from '../shared/EntityLink.tsx'
import CostCalculationFloat from '../shared/CostCalculationFloat.tsx'
import { COPY_SELECTOR, deferCopySurfaceAction } from '../shared/textAffordances.ts'
import { primaryToolbarButtonClassName } from '../shared/toolbarButtonStyles'
import type { StockChangeHeaderActions } from './StockChangeSection'
import {
  ProductBatchPreview,
  ProductDiscountBadge,
  ProductPriceStack,
  ProductStockCell,
  ProductSupplierCell,
} from './surfaces/ProductRowParts'
import { useIsPageActive } from '../shared/pageActivity'
import PendingReviewSync from '../shared/PendingReviewSync'
import PendingReviewTag from '../shared/PendingReviewTag'
import { noteQueuedForReview } from '../../utils/pendingReviewTargets.ts'
import { buildProductCategorySections, toProductId } from '../../utils/productGrouping.ts'
import { useTwinDismissals } from '../shared/useTwinDismissalsLoader.ts'
import { hideZeroStockGroupedChildRows, startsCollapsedGroup } from '../../utils/productGroupVisibility.ts'
import { useActionHistory } from '../../utils/actionHistory.ts'
import { cloneHistorySnapshot, extractHistoryResultId, resolveCreatedHistorySnapshot } from '../../utils/historyHelpers.ts'
import { UNDO_HIDDEN_VALUE_FALLBACK, undoNeedsHiddenValue, undoNeedsHiddenValueIn } from '../../utils/hiddenValueUndo.ts'
import { createProductHistoryRequestId, orderProductRestoreSnapshots } from './history/productHistoryHelpers.ts'
import { toggleIdSet } from '../../utils/recordFilters.ts'
import { toggleMultiValue } from '../../utils/multiSelect.ts'
import { aggregateInitialOptions, compareInitialKeys } from '../../utils/initials.ts'
import { runConcurrentTasks } from '../../utils/bulkOps.ts'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards.ts'
import { createLongPressHandlers, createLongPressState, consumeLongPressClick } from '../../utils/longPress.ts'
import type { LongPressState } from '../../utils/longPress.ts'
import { isApiVersionMismatchError, isWriteConflictError } from '../../api/http.ts'
import { captureActorReadScope, assertActorReadScope, isActorReadScopeCurrent } from '../../api/actorReadScope.ts'
import { mergeDuplicateChunkCanContinueAutomatically, mergeDuplicateChunkRequiresManualResume } from './mergeDuplicatesRun.ts'
import { getKhmerTextProps, withKhmerTextClass } from '../../utils/scriptTypography.ts'
import {
  beginTrackedRequest,
  getFirstLoaderError,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  settleLoaderMap,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import { getContrastingTextColor } from '../../utils/color.ts'
import {
  DEFAULT_META_PILL_COLOR,
  PRODUCTS_AUX_OPTIONS_TIMEOUT_MS,
  PRODUCTS_FILTER_META_TIMEOUT_MS,
  PRODUCTS_BY_ID_TIMEOUT_MS,
  PRODUCT_WRITE_MUTATION_TIMEOUT_MS,
  PRODUCT_DELETE_MUTATION_TIMEOUT_MS,
  PRODUCT_IMAGE_UPLOAD_TIMEOUT_MS,
  PRODUCT_STOCK_MUTATION_TIMEOUT_MS,
} from './config/productPageConfig.ts'
import {
  normalizeBrandLookup,
  parseBrandColorMap,
  useDebouncedValue,
} from './helpers/productPageHelpers.ts'
import { productSearchDelay } from '../../utils/productSearchDelay.ts'
import {
  buildProductLightboxGalleryInput,
  buildProductLightboxState,
  buildGroupThumbnailState, buildProductThumbnailState,
  normalizeProductGallery,
  updateProductLightboxIndex,
} from './helpers/productGalleryHelpers.ts'
import {
  buildProductSearchTerms,
  filterProductsForPage,
  getProductBranchQuantity,
} from './helpers/productFilterHelpers.ts'
import { parseProductSearchStockToken } from '../../utils/searchTerms.ts'
import {
  buildJumpTargetIdsByLetter,
  buildParentProductIdSet,
  buildProductIdMap,
  buildProductPaginationState,
  buildSelectedProducts,
  buildSelectedVisibleIds,
  buildVisibleProductIds,
  isSelectionScopeFullySelected as isSelectionScopeFullySelectedHelper,
  isSelectionScopePartiallySelected as isSelectionScopePartiallySelectedHelper,
  normalizePositiveProductIds,
} from './helpers/productSelectionHelpers.ts'
import {
  buildProductGroupSummaryParts,
} from './helpers/productGroupViewHelpers.ts'
import {
  buildBranchNameByIdMap,
  buildNameLookupMap,
  buildProductRowDisplayState,
  buildProductBranchSummaryLabel,
  buildProductBrandOptions,
} from './helpers/productDisplayHelpers.ts'
import {
  buildProductExportScopes,
  buildProductFilterSections,
  countActiveProductFilters,
  isProductCategorySelected,
  toggleProductCategoryValues,
} from './helpers/productMenuHelpers.ts'
import { buildProductSupplierOptions } from './helpers/productSupplierOptions.ts'
import { snapshotHoldsStock } from './helpers/productSnapshotStock.ts'
import { undoOutcomeText, type UndoKept } from './helpers/undoOutcome.ts'
import { buildHierarchicalCategoryFilterOptions } from '../shared/CategoryFilterOptions.tsx'
import { buildAvailabilityFilterSection } from '../shared/AvailabilityFilterOptions.tsx'
import { buildSearchModeFilterSection } from '../shared/SearchModeFilterOptions.tsx'
import { buildAutoMergedFilterSection } from './AutoMergedFilterOptions.tsx'
import { FAST_STOCK_IN_RESTORE_HOST, RESTORE_WORK_EVENT, canRestoreMinimizedWork, captureMinimizedWorkRestoreScope, consumePendingRestore, markRestoreHandled, minimizeWork, peekPendingRestore, reparkDeniedRestore, type MinimizedWorkEntry } from '../../utils/minimizedWork.ts'
import { clearWorkDraft, readWorkDraft, scopedWorkDraftKey } from '../../utils/workDrafts.ts'
import { readStockAdjustDraft } from '../../utils/stockAdjustDraft.ts'
import { stockSessionHasItems, stockSessionSavedScope } from '../../utils/stockSessionBusy.ts'
import { buildIssuesFilterSection } from '../shared/IssuesFilterOptions.tsx'
import { buildPromotionsFilterSection } from '../shared/PromotionsFilterOptions.ts'
import type { PromotionRule } from '../../utils/promotionRules.ts'
import type { LowStockConfig } from '../../utils/lowStockSettings.ts'
import type { BulkDeleteJobStatus } from '../../api/productWriteTransport.ts'
import { getPossiblySameProducts } from '../../api/productWriteTransport.ts'
import { keepBothDuplicate } from '../shared/twinDismissalsTransport.ts'
import { useMergeStockChoice } from './useMergeStockChoice.tsx'
import { buildExactDuplicateIndex, extractDuplicateClusters, findRowDuplicateInfo, type ExactDuplicateInfo } from '../../utils/exactDuplicateProducts.ts'
import DuplicateResolverControl from './DuplicateResolverControl.tsx'
import UnmergedTwinTag from './UnmergedTwinTag.tsx'
import { unmergedTwinHint } from './unmergedTwinHint.ts'
import { catalogHasBarcode, isProductSearchTooShort, productSearchRequest, useProductSearchIndex } from '../../api/productSearchIndex.ts'
// The section chips below are the same chrome HubSectionNav renders, styled
// from the same stylesheet (see the row's `bos-nav-chrome` class).
import '../navigation/nav-chrome.css'

const ManageCategoriesModal = lazyRetry(() => import('./lookups/ManageCategoriesModal'), 'products-manage-categories-modal')
// Part 241: the restricted image-only view, split out so the wrapper
// default export below never has to pull in the full ~3400-line editor's
// bundle for a user who will only ever see this lightweight surface.
const ProductsImageOnlyView = lazyRetry(() => import('./ProductsImageOnlyView.tsx'), 'products-image-only-view')
const StockChangeSection = lazyRetry(() => import('./StockChangeSection.tsx'), 'products-stock-change-section')
const ProductDuplicatesTab = lazyRetry(() => import('./ProductDuplicatesTab.tsx'), 'products-duplicates-tab')
const ManageBrandsModal = lazyRetry(() => import('./lookups/ManageBrandsModal'), 'products-manage-brands-modal')
const ManageUnitsModal = lazyRetry(() => import('./lookups/ManageUnitsModal'), 'products-manage-units-modal')
const ImportModeWizard = lazyRetry(() => import('./import/ImportModeWizard'), 'products-bulk-import-wizard')
const VariantFormModal = lazyRetry(() => import('./forms/VariantFormModal'), 'products-variant-form-modal')
const ProductForm = lazyRetry(() => import('./forms/ProductForm'), 'products-product-form')
// The one Stock Session: header Add, the detail's Adjust stock, the select-mode
// stock panel and old parked chips all open it (owner, 30 Sep 2026).
const FastStockInModal = lazyRetry(() => import('../inventory/FastStockInModal'), 'products-stock-session')
type StockMode = import('../inventory/FastStockInModal').StockMode
const StockReasonsManagerModal = lazyRetry(() => import('../shared/StockReasonsManagerModal'), 'products-stock-reasons-manager')
const ProductDetailModal = lazyRetry(() => import('./surfaces/ProductDetailModal'), 'products-product-detail-modal')
// Reused as-is from Inventory's own batches surface (see ManageBatchesModal.tsx)
// rather than duplicated -- the "click to view/manage batches" affordance the
// Products detail modal now opens onto is the same live-fetched, per-branch
// batch editor Inventory already ships, not a second copy of it.
const ManageBatchesModal = lazyRetry(() => import('../inventory/ManageBatchesModal'), 'products-manage-batches-modal')
const ImageGalleryLightbox = lazyRetry(() => import('../shared/ImageGalleryLightbox'), 'products-image-gallery-lightbox')
const ExportFieldsModal = lazyRetry(() => import('./ExportFieldsModal'), 'products-export-fields-modal')
const ActionHistoryBar = lazyRetry(() => import('../shared/ActionHistoryBar'), 'products-action-history-bar')

type EntityId = string | number
type Loader<T = unknown> = () => Promise<T>
type ProductWriteHelpers = typeof import('./helpers/productWriteHelpers.ts')
type NotificationTone = 'error' | 'info' | 'success' | 'warning' | string
type SearchMode = 'AND' | 'OR'
type ProductSortDirection = 'asc' | 'desc' | 'name_asc' | 'name_desc'
type BulkEditMode = 'branch' | 'info' | 'pricing' | 'stock' | null
// 'form' is the bare product form, used for EDIT and for the minimized
// add-product chip's restore; adding products goes through the Stock Session.
type ProductModalMode = 'brands' | 'bulk' | 'cats' | 'form' | 'units' | null
type ProductFormTab = 'basic' | 'pricing' | 'stock'

interface BranchStockRow {
  branch_id?: EntityId | null
  branch_name?: string
  quantity?: number | string | null
  [key: string]: unknown
}

interface ProductRecord {
  id?: EntityId
  name?: string
  sku?: string
  barcode?: string
  category?: string
  brand?: string
  unit?: string
  supplier?: string
  description?: string
  parent_id?: EntityId | null
  image_path?: string | null
  image_gallery?: unknown[]
  branch_stock?: BranchStockRow[]
  stock_quantity?: number | string | null
  created_at?: string
  updated_at?: string
  cost_price_usd?: number | string | null
  cost_price_khr?: number | string | null
  selling_price_usd?: number | string | null
  selling_price_khr?: number | string | null
  // The 2026-09-04 ruling: the tier this app called "VIP" (special_price_*) was
  // always the WHOLESALE price. Migration 0111 copied those values into
  // wholesale_price_* and zeroed special_price_*, so the old pair is dead and
  // this record only knows about the surviving one.
  wholesale_price_usd?: number | string | null
  wholesale_price_khr?: number | string | null
  low_stock_threshold?: number | string | null
  out_of_stock_threshold?: number | string | null
  is_active?: boolean | number | null
  is_group?: boolean | number | null
  // Present on the display rows of buildProductGroups (ownRows in
  // utils/productGrouping.ts): the row's own product id, as a one-element list.
  // Selection and bulk actions read it, so a row always acts on its own record.
  __mergedProductIds?: EntityId[]
  [key: string]: unknown
}

interface LookupRecord {
  id?: EntityId
  name?: string
  color?: string
  [key: string]: unknown
}

interface BranchRecord extends LookupRecord {
  is_default?: boolean | number | null
}

type ProductFilterInitial = {
  count: number
  key: string
  label: string
  type?: string
}

type InitialOptionInput = {
  count?: unknown
  key?: unknown
  label?: unknown
  value?: unknown
}

type ProductFilterMeta = {
  brands: string[]
  categories: string[]
  suppliers: string[]
  initials: ProductFilterInitial[]
}

// `boolean` is in the index signature for the relative price-adjustment
// controls below (which fields to move, whether to skip unpriced products) --
// they are checkboxes, and coercing them to 'true'/'false' strings here
// would just move the parsing somewhere less obvious.
type BulkEditForm = Record<string, string | number | boolean | undefined> & {
  action?: string
  branchId?: EntityId | ''
  brand?: string
  category?: string
  low_stock_threshold?: string | number
  cost_price_khr?: string | number
  cost_price_usd?: string | number
  purchase_price_khr?: string | number
  purchase_price_usd?: string | number
  qty?: string | number
  selling_price_khr?: string | number
  selling_price_usd?: string | number
  // Renamed from special_price_khr/usd with the tier itself (2026-09-04
  // ruling); the adjust_wholesale toggle below was adjust_special.
  wholesale_price_khr?: string | number
  wholesale_price_usd?: string | number
  supplier?: string
  unit?: string
  // Relative price adjustment (see runBulkProductPriceAdjustment).
  adjust_direction?: string
  adjust_amount?: string | number
  adjust_currency?: string
  adjust_selling?: boolean
  adjust_wholesale?: boolean
  adjust_cost?: boolean
  adjust_skip_zero?: boolean
}

type RestoredProductEntry = {
  restoredId?: EntityId
  snapshot?: ProductRecord
}

// Mounted inside the float's Suspense: a parked chip is consumed only once
// the lazy float has really committed, so a failed chunk load keeps it.
function StockAdjustRestoreCommit({ onCommit }: { onCommit: () => void }) {
  useEffect(() => { onCommit() }, [onCommit])
  return null
}

// The session takes a product with a real id; a list row always has one.
function sessionProduct(product: ProductRecord | null | undefined): (ProductRecord & { id: EntityId }) | null {
  return product?.id != null ? { ...product, id: product.id } : null
}

// What the Stock Session opens with: the mode, a pre-picked product, queued
// Items, or a draft parked by one of the retired forms.
type ProductsStockSession = {
  mode: StockMode
  product?: ProductRecord | null
  lines?: Array<{ product: ProductRecord & { id: EntityId }; quantity: number; mode: StockMode }>
  legacyDraft?: { kind: 'stock_adjust' | 'create_products_session'; data: unknown } | null
}

type ProductLightboxState = {
  images: string[]
  index: number
  title: string
} | null

type VariantParentRecord = ProductRecord & {
  id: EntityId
  name: string
}

type ProductApiResponse = Record<string, unknown> & {
  data?: ProductRecord | null
  error?: string
  id?: EntityId
  item?: ProductRecord | null
  message?: string
  path?: string
  success?: boolean
}

type MergeDuplicateRequestOptions = { costReview?: MergeCostReview; requestId?: string; signal?: AbortSignal; manifest?: LeadingZeroMergeManifest }

type MergeDuplicateProductsResult = ProductApiResponse & {
  complete?: boolean
  blockedOnly?: boolean
  interrupted?: boolean
  interruptionCode?: 'merge_budget_reached' | 'merge_infrastructure_interrupted' | null
  stalled?: boolean
  madeProgress?: boolean
  mergedGroups?: number
  mergedProducts?: number
  undoPendingCount?: number
  remainingProductsBefore?: number
  remainingProducts?: number | null
  maxAdditionalRequests?: number | null
  processedCaseKeys?: string[]
  mergeOperationIds?: string[]
  undoPendingOperationIds?: string[]
  refusals?: Array<{
    caseKey?: string
    mergedId?: number
    mergedName?: string | null
    code?: string
    error?: string
  }>
}

type ProductSearchResponse = {
  filters?: Partial<ProductFilterMeta>
  tagged_lots?: TaggedStockRow[]
  initials?: unknown[]
  items?: ProductRecord[]
  total?: number
  pageSize?: number
}

type ProductReadModule = typeof import('../../api/productReadTransport.ts')
type ProductWriteModule = typeof import('../../api/productWriteTransport.ts')
type LookupModule = typeof import('../../api/lookupTransport.ts')
type BranchModule = typeof import('../../api/branchTransport.ts')
type InventoryWriteModule = typeof import('../../api/inventoryWriteTransport.ts')
type ProductImageUploadModule = typeof import('../../api/productImageUploadTransport.ts')

type ProductApi = {
  clearStock: (payload: Record<string, unknown>) => Promise<ProductApiResponse | undefined>
  createProduct: (payload: Record<string, unknown>, assertCurrent?: () => void) => Promise<ProductApiResponse | undefined>
  deleteProduct: (id: EntityId, reason?: string, expectedUpdatedAt?: string | null) => Promise<ProductApiResponse | undefined>
  undoRemoval: (historyId: number, generation: number) => Promise<ProductApiResponse | undefined>
  startBulkDeleteJob: (ids: EntityId[], reason: string) => Promise<{ jobId: string; totalCount: number }>
  getBulkDeleteJobStatus: (jobId: string) => Promise<BulkDeleteJobStatus>
  cancelBulkDeleteJob: (jobId: string) => Promise<void>
  getBranches: () => Promise<BranchRecord[]>
  getCategories: () => Promise<LookupRecord[]>
  getProductFilters: (query?: Record<string, unknown>) => Promise<Partial<ProductFilterMeta> | undefined>
  getProductsByIds: (ids: number[], options?: Record<string, unknown>) => Promise<ProductRecord[]>
  getUnits: () => Promise<LookupRecord[]>
  mergeDuplicates: (options?: MergeDuplicateRequestOptions) => Promise<ProductApiResponse | undefined>
  previewMergeDuplicates: (options?: { signal?: AbortSignal; scope?: 'leading_zero' }) => Promise<ProductApiResponse | undefined>
  previewZeroQuantityCandidates: (thresholdDays?: number) => Promise<ProductApiResponse | undefined>
  deleteZeroQuantityProducts: (ids: number[], thresholdDays?: number) => Promise<ProductApiResponse | undefined>
  previewWireImages: () => Promise<ProductApiResponse | undefined>
  wireImages: (changes: WireImageChange[]) => Promise<ProductApiResponse | undefined>
  unwireImages: (productIds: number[]) => Promise<ProductApiResponse | undefined>
  invalidateProductReadCacheForReconciliation: () => Promise<void>
  searchProducts: (query: Record<string, unknown>) => Promise<ProductSearchResponse | ProductRecord[] | undefined>
  transferStockBulk: (payload: Record<string, unknown>) => Promise<ProductApiResponse | undefined>
  updateProduct: (id: EntityId, payload: Record<string, unknown>, assertCurrent?: () => void) => Promise<ProductApiResponse | undefined>
  uploadProductImage: (payload: Record<string, unknown>, assertCurrent?: () => void) => Promise<ProductApiResponse | undefined>
}

type ProductsAppContext = {
  // Per-action gate (utils/permissionActions.ts) -- the same table the
  // admin permission editor renders, so a button's visibility here always
  // matches what an admin was shown when they granted the tier.
  can: (permissionKey: string, actionKey: string) => boolean
  exchangeRate: number
  fmtKHR: (value: unknown) => string
  fmtUSD: (value: unknown) => string
  getPermissionTier: (key: string) => string
  hasPermission: (key: string) => boolean
  khrSymbol: string
  // Section switching commits through the app's guarded navigation, the
  // same as every other hub page (see useHubSection below).
  navigateTo: (page: string, anchor?: string) => void
  notify: (message: string, tone?: NotificationTone) => void
  settings: Record<string, unknown>
  t: (key: string) => string
  usdSymbol: string
  user: { id?: EntityId; name?: string; username?: string; role_code?: string; permissions?: Record<string, unknown> | string; role_permissions?: Record<string, unknown> | string } | null
}

type ProductsSyncContext = {
  syncChannel?: {
    channel?: string
    reason?: string
    source?: string
    ts?: number
  } | null
}

type ProductGroupLike = {
  anchorId?: EntityId
  hasMultipleItems: boolean
  ids: EntityId[]
  items: ProductRecord[]
  rows: ProductRecord[]
  key: string
  name: string
  stockTotal?: number
}

type ProductSectionLike = {
  groups: ProductGroupLike[]
  id: string
  ids: EntityId[]
  items: ProductRecord[]
  label: string
}

const useProductsApp = useApp as () => ProductsAppContext
const useProductsSync = useSync as () => ProductsSyncContext

let productReadModulePromise: Promise<ProductReadModule> | null = null
let productWriteModulePromise: Promise<ProductWriteModule> | null = null
let lookupModulePromise: Promise<LookupModule> | null = null
let branchModulePromise: Promise<BranchModule> | null = null
let inventoryWriteModulePromise: Promise<InventoryWriteModule> | null = null
let productImageUploadModulePromise: Promise<ProductImageUploadModule> | null = null

function loadProductReadModule(): Promise<ProductReadModule> {
  if (!productReadModulePromise) productReadModulePromise = import('../../api/productReadTransport.ts')
  return productReadModulePromise
}

function loadProductWriteModule(): Promise<ProductWriteModule> {
  if (!productWriteModulePromise) productWriteModulePromise = import('../../api/productWriteTransport.ts')
  return productWriteModulePromise
}

function loadLookupModule(): Promise<LookupModule> {
  if (!lookupModulePromise) lookupModulePromise = import('../../api/lookupTransport.ts')
  return lookupModulePromise
}

function loadBranchModule(): Promise<BranchModule> {
  if (!branchModulePromise) branchModulePromise = import('../../api/branchTransport.ts')
  return branchModulePromise
}

function loadInventoryWriteModule(): Promise<InventoryWriteModule> {
  if (!inventoryWriteModulePromise) inventoryWriteModulePromise = import('../../api/inventoryWriteTransport.ts')
  return inventoryWriteModulePromise
}

function loadProductImageUploadModule(): Promise<ProductImageUploadModule> {
  if (!productImageUploadModulePromise) productImageUploadModulePromise = import('../../api/productImageUploadTransport.ts')
  return productImageUploadModulePromise
}

function captureProductWriteGuard(assertCurrent?: () => void): () => void {
  const scope = captureActorReadScope('products')
  return () => { assertActorReadScope(scope, false); assertCurrent?.() }
}

const productApi: ProductApi = {
  clearStock: async (payload) => toProductApiResponse(await (await loadInventoryWriteModule()).clearStock(payload)),
  createProduct: async (payload, assertCurrent) => {
    const check = captureProductWriteGuard(assertCurrent)
    const module = await loadProductWriteModule()
    check()
    return toProductApiResponse(await module.createProduct(payload, check))
  },
  deleteProduct: async (id, reason, expectedUpdatedAt) => toProductApiResponse(await (await loadProductWriteModule()).deleteProduct(id, reason, expectedUpdatedAt)),
  undoRemoval: async (historyId, generation) => toProductApiResponse(await (await import('../../api/actionHistoryTransport.ts')).undoActionHistory(historyId, { require_applied: true, expected_generation: generation })),
  startBulkDeleteJob: async (ids, reason) => (await loadProductWriteModule()).startBulkDeleteJob(ids as Array<string | number>, reason),
  getBulkDeleteJobStatus: async (jobId) => (await loadProductWriteModule()).getBulkDeleteJobStatus(jobId),
  cancelBulkDeleteJob: async (jobId) => { await (await loadProductWriteModule()).cancelBulkDeleteJob(jobId) },
  getBranches: async () => (await (await loadBranchModule()).getBranches()) as BranchRecord[],
  getCategories: async () => (await (await loadLookupModule()).getCategories()) as LookupRecord[],
  getProductFilters: async (query = {}) => {
    const module = await loadProductReadModule()
    return (await module.getProductFilters(query as Parameters<ProductReadModule['getProductFilters']>[0])) as Partial<ProductFilterMeta>
  },
  getProductsByIds: async (ids, options = {}) => {
    const module = await loadProductReadModule()
    const result = await module.getProductsByIds(ids, options as Parameters<ProductReadModule['getProductsByIds']>[1])
    if (Array.isArray(result)) return result as ProductRecord[]
    if (isObjectRecord(result) && Array.isArray(result.items)) return result.items as ProductRecord[]
    return []
  },
  getUnits: async () => (await (await loadLookupModule()).getUnits()) as LookupRecord[],
  mergeDuplicates: async (options) => {
    const module = await loadProductWriteModule()
    const merge = module.mergeDuplicateProducts as (request?: MergeDuplicateRequestOptions) => Promise<unknown>
    return toProductApiResponse(await merge(options))
  },
  previewMergeDuplicates: async (options) => toProductApiResponse(await (await loadProductWriteModule()).previewMergeDuplicateProducts(options)),
  previewZeroQuantityCandidates: async (thresholdDays) => toProductApiResponse(await (await loadProductWriteModule()).previewZeroQuantityCandidates(thresholdDays)),
  deleteZeroQuantityProducts: async (ids, thresholdDays) => toProductApiResponse(await (await loadProductWriteModule()).deleteZeroQuantityProducts(ids, thresholdDays)),
  previewWireImages: async () => toProductApiResponse(await (await loadProductWriteModule()).previewWireProductImages()),
  wireImages: async (changes) => toProductApiResponse(await (await loadProductWriteModule()).wireProductImages(changes)),
  unwireImages: async (productIds) => toProductApiResponse(await (await loadProductWriteModule()).unwireProductImages(productIds)),
  invalidateProductReadCacheForReconciliation: async () => {
    const module = await loadProductReadModule()
    module.invalidateProductReadCacheForReconciliation()
  },
  searchProducts: async (query) => {
    const module = await loadProductReadModule()
    return (await module.searchProducts(query as Parameters<ProductReadModule['searchProducts']>[0])) as ProductSearchResponse | ProductRecord[]
  },
  transferStockBulk: async (payload) => toProductApiResponse(await (await loadBranchModule()).transferStockBulk(payload)),
  updateProduct: async (id, payload, assertCurrent) => {
    const check = captureProductWriteGuard(assertCurrent)
    const module = await loadProductWriteModule()
    check()
    return toProductApiResponse(await module.updateProduct(id, payload, check))
  },
  uploadProductImage: async (payload, assertCurrent) => {
    const check = captureProductWriteGuard(assertCurrent)
    const module = await loadProductImageUploadModule()
    check()
    return toProductApiResponse(await module.uploadProductImage(payload, check))
  },
}

function getProductApi(): ProductApi {
  return productApi
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function toProductApiResponse(value: unknown): ProductApiResponse {
  return isObjectRecord(value) ? value : {}
}

function scrollNodeWithOffset(node: HTMLElement | null, offset = 96): void {
  if (!node) return
  // `.page-scroll` (see main.css) is the actual scrolling element for
  // every page in this app -- the page body is `flex:1` with its own
  // `overflow-y-auto`, not the window -- so scrolling `window` here was a
  // latent bug: it would silently do nothing on any layout where the
  // window itself doesn't scroll (which is every page). Never surfaced
  // before because this function's only caller (jumpToLetter) was wired
  // up but never actually rendered anywhere until this session. Walk up
  // to the real scroll container and adjust its scrollTop directly;
  // window.scrollTo kept only as a last-resort fallback if no such
  // ancestor is found.
  const scrollParent = node.closest('.page-scroll') as HTMLElement | null
  if (scrollParent) {
    const delta = node.getBoundingClientRect().top - scrollParent.getBoundingClientRect().top - offset
    scrollParent.scrollTo({ top: Math.max(0, scrollParent.scrollTop + delta), behavior: 'smooth' })
    return
  }
  const top = node.getBoundingClientRect().top + window.scrollY - offset
  window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
}

let productWriteHelpersPromise: Promise<ProductWriteHelpers> | null = null

function loadProductWriteHelpers(): Promise<ProductWriteHelpers> {
  productWriteHelpersPromise ||= import('./helpers/productWriteHelpers.ts')
  return productWriteHelpersPromise
}

function summarizeProductRun(run: { failures?: { item?: unknown }[]; successes?: { item?: unknown }[] } = {}) {
  const updatedIds = (run.successes || [])
    .map((entry) => Number(entry?.item))
    .filter((id) => Number.isFinite(id) && id > 0)
  const failedIds = (run.failures || [])
    .map((entry) => Number(entry?.item))
    .filter((id) => Number.isFinite(id) && id > 0)
  return {
    done: updatedIds.length,
    failed: failedIds.length,
    failedIds,
    updatedIds,
  }
}

function aggregateProductInitials(rows: unknown): ProductFilterInitial[] {
  const source = Array.isArray(rows) ? rows.filter(isObjectRecord) : []
  return aggregateInitialOptions(source as InitialOptionInput[])
}

function toLookupOptions<T extends LookupRecord>(items: T[]): Array<T & { id: EntityId; name: string }> {
  return items
    .filter((item) => item?.id !== undefined && item?.id !== null && String(item?.name || '').trim())
    .map((item) => ({ ...item, id: item.id as EntityId, name: String(item.name) }))
}

function toModalProduct(product: ProductRecord | null): ProductRecord | null {
  if (!product) return null
  return {
    ...product,
    id: product.id ?? 0,
    name: String(product.name || ''),
    image_path: product.image_path || undefined,
    stock_quantity: Number(product.stock_quantity || 0),
    selling_price_usd: Number(product.selling_price_usd || 0),
  }
}

function toVariantParentProduct(product: ProductRecord | null): VariantParentRecord | null {
  const normalized = toModalProduct(product)
  if (!normalized?.id || !normalized.name) return null
  return { ...normalized, id: normalized.id, name: String(normalized.name) }
}

function toLightboxState(value: ReturnType<typeof updateProductLightboxIndex>, fallback: ProductLightboxState): ProductLightboxState {
  if (!value || !Array.isArray(value.images) || !value.images.length) return null
  return {
    images: value.images,
    index: Number(value.index || 0),
    title: String(value.title || fallback?.title || ''),
  }
}


// Split (Part 241) into a thin wrapper + the pre-existing full editor, kept
// under its old name below and NOT exported directly anymore -- this is a
// routing decision only, nothing about ProductsFullEditor's own body
// changed. Safer than threading an image-only conditional through this
// component's ~3400-line hook chain (every hook here assumes full product
// shape/state); a completely separate lightweight view can't accidentally
// break on a field this restricted role never receives.
export default function Products() {
  const { getPermissionTier, can, user } = useProductsApp()
  // Mirrors AppContext.tsx's canAccessPage()/the backend's isImageOnlyUser()
  // shape: only the user whose ONE route into this page is
  // 'products_image_only' gets the restricted view. Anyone with real
  // `products` access renders the full editor exactly as before, even if
  // 'products_image_only' also happens to be set on their role --
  // Review users keep the full editor with its existing approval workflow.
  const isImageOnlyUser = getPermissionTier('products') === 'none' && can('products_image_only', 'view')
  if (isImageOnlyUser) {
    return (
      <Suspense fallback={<div className="page-scroll flex flex-1 items-center justify-center p-8 text-gray-400">...</div>}>
        <ProductsImageOnlyView />
      </Suspense>
    )
  }
  // keyed by user: the column choice is stored per user and read once on mount.
  return can('products', 'view') ? <ProductsFullEditor key={String(user?.id ?? 'anon')} /> : null
}

// ---------------------------------------------------------------------------
// Product row / child row memo boundary (P4-4b item 3)
// ---------------------------------------------------------------------------
// renderDesktopProductRow/renderMobileProductCard below used to be plain
// closures invoked directly inside ProductsListSurface's .map() for every
// visible row, on every render of this ~5500-line component -- a totally
// unrelated state change (a filter chip, a different section's toggle, an
// in-flight duplicate merge elsewhere) still rebuilt every row's JSX from
// scratch, because there was no component boundary for React to bail out
// at. Two extracted, memoized components below give React exactly that
// boundary (same fix POS.tsx's ProductCard got in
// hotRowMemoBoundaries.test.ts): a row only re-renders when its own
// `product`/`indented` or the shared `ctx` object actually changes.
//
// `ctx` bundles every value the row bodies read from Products.tsx's own
// scope (previously plain closures over them) and is rebuilt via useMemo
// with the same dependency list renderDesktopProductRow/
// renderMobileProductCard already declared (see productRowCtx below) --
// it only changes identity when one of those dependencies actually
// changes. The row bodies themselves are unchanged from before: each
// component destructures `ctx` back into the same local names the body
// already used, so no line inside either JSX tree had to change.
type ProductRowCtx = {
  branchFilter: string
  branchNameById: Map<string, unknown>
  catMap: Record<string, LookupRecord>
  copy: ReturnType<typeof useCopyFloat>
  exchangeRate: number
  fmtKHR: (value: unknown) => string
  fmtUSD: (value: unknown) => string
  getBranchQty: (product: Record<string, unknown>, branchId: unknown) => unknown
  getBranchSummaryLabel: (product: Record<string, unknown>) => string
  getBrandColor: (brandName: unknown) => string
  getLongPressState: (rowId: number) => LongPressState
  isSelectionScopeFullySelected: (ids: EntityId[]) => boolean
  isSelectionScopePartiallySelected: (ids: EntityId[]) => boolean
  openLightbox: (gallery: unknown, startIndex?: number, title?: string) => void
  promotionRules: PromotionRule[]
  lowStockConfig: LowStockConfig
  renderMetaPill: (item: { className?: string; color?: string; key: string; label?: unknown } | null) => ReactNode
  renderUnitChip: (unitName: string | undefined) => ReactNode
  selectionModeActive: boolean
  t: (key: string) => string
  toggleSelectionScope: (ids: EntityId[], checked: boolean) => void
  tr: (key: string, fallbackEn?: string, fallbackKm?: string) => string
  exactDuplicateIndex: Map<number, ExactDuplicateInfo>
  dupResolverBusyKey: string | null
  canMergeDuplicates: boolean
  handleDuplicateKeepThis: (keepId: number, info: ExactDuplicateInfo) => Promise<void>
  handleDuplicateKeepBoth: (info: ExactDuplicateInfo) => Promise<void>
  navigateTo: (page: string, anchor?: string) => void
  setDetailProduct: (product: ProductRecord | null) => void
  // Owner, 25 Sep 2026: "clicking cost must open the cost details directly".
  openCostFloat: (product: ProductRecord) => void
  // Excel-style table (19 Oct 2026): the data columns to draw, the role's price
  // switch (a locked price is shown muted), and the one active branch if there is one.
  columns: readonly ProductColumn[]
  canEditPrices: boolean
  canEditSupplier: boolean
  soleBranchName: string
  // The one row whose barcode is exactly what was scanned or typed (null when
  // none, or when two rows share it): marked and scrolled to, never opened.
  scanHitId: EntityId | null
}

// Classes for that row. A <tr> takes no ring, so the brass edge is an inset
// shadow on every cell over a brass tint; the mobile card uses an inset
// outline (the dark theme forces its own box-shadow on .card).
const SCAN_HIT_ROW_CLASS = 'bg-primary-50 dark:bg-primary-900/20 [&>td]:[box-shadow:inset_0_2px_0_0_var(--ui-accent,#9c7a3c),inset_0_-2px_0_0_var(--ui-accent,#9c7a3c)]'
const SCAN_HIT_CARD_CLASS = 'outline outline-2 -outline-offset-2 outline-primary-500'

function ProductDesktopRowComponent({ product: p, indented = false, ctx }: { product: ProductRecord; indented?: boolean; ctx: ProductRowCtx }) {
  const {
    branchFilter, branchNameById, catMap, copy, exchangeRate, fmtKHR, fmtUSD,
    getBranchQty, getBranchSummaryLabel, getBrandColor, getLongPressState,
    isSelectionScopeFullySelected, isSelectionScopePartiallySelected, openLightbox,
    promotionRules, lowStockConfig, renderMetaPill, selectionModeActive,
    t, toggleSelectionScope, tr, exactDuplicateIndex, dupResolverBusyKey,
    canMergeDuplicates, handleDuplicateKeepThis, handleDuplicateKeepBoth, navigateTo,
    setDetailProduct, openCostFloat, columns, canEditPrices, canEditSupplier, soleBranchName, scanHitId,
  } = ctx
    const productId = p.id ?? 0
    const scanHit = scanHitId !== null && p.id === scanHitId
    const productName = String(p.name || '')
    const sellingUsd = Number(p.selling_price_usd || 0)
    // Was specialUsd/specialKhr off special_price_*, rendered as "VIP". The
    // 2026-09-04 ruling deleted that tier: it was the wholesale price all
    // along, and migration 0111 moved the very same numbers into
    // wholesale_price_*, so this row keeps showing the same figures under the
    // name they should always have had.
    const wholesaleUsd = Number(p.wholesale_price_usd || 0)
    const {
      compactMeta,
      marginPct,
      marginUsd,
      promotion,
      costUsd,
      qty,
      selectedBranchName,
      stockStatusTextClass,
    } = buildProductRowDisplayState(p, {
      branchFilter,
      branchNameById,
      catMap,
      exchangeRate,
      getBranchQty,
      getBranchSummaryLabel,
      getBrandColor,
      t,
      promotionRules,
      lowStock: lowStockConfig,
    })
    const thumbnailState = buildProductThumbnailState(p)
    // Every product record is its own row (owner, 16 Nov 2026: no folded
    // duplicates), so a row's scope is its own id; __mergedProductIds is the
    // one-element list buildProductGroups gives each row. The fallback to
    // [productId] covers rows that did not come through it.
    const rowScopeIds = p.__mergedProductIds?.length ? p.__mergedProductIds : [productId]
    const rowSelected = isSelectionScopeFullySelected(rowScopeIds)
    // Exact duplicate (same real barcode + same name, per the server sweep)?
    // If so, the row's normal click-to-detail "Manage/Product" flow is
    // suppressed (user spec item #3) -- the inline resolver below is the only
    // action until it's kept-one/kept-both.
    const dupInfo = findRowDuplicateInfo(exactDuplicateIndex, productId, rowScopeIds)
    // Long-press/click-hold enters select mode by selecting this row;
    // once select mode is active (selectionModeActive, derived from
    // selectedIds.size), the row's own onClick below toggles selection
    // directly and these handlers are skipped entirely (disabled), so a
    // plain click never has to wait out the hold once selecting is live.
    // Not a hook -- see utils/longPress.ts -- this row's persistent
    // timer slot comes from the shared Map keyed by product id.
    const rowLongPressState = getLongPressState(Number(productId))
    const longPress = createLongPressHandlers(rowLongPressState, {
      disabled: selectionModeActive,
      reportControlTaps: true,
      onLongPress: () => toggleSelectionScope(rowScopeIds, true),
      onClick: (target) => {
        if (dupInfo) return
        const copyTarget = (target as Element | null)?.closest?.(COPY_SELECTOR)
        if (copyTarget) {
          deferCopySurfaceAction(copyTarget, () => setDetailProduct(p))
          return
        }
        if ((target as Element | null)?.closest?.('button, a[href], input, select, textarea, label, summary')) return
        setDetailProduct(p)
      },
    })
    // The native `click` that follows this same press-release still
    // fires once selectionModeActive flips true and swaps this element's
    // onClick out from under it -- consumeLongPressClick() eats exactly
    // that one ghost click instead of letting it immediately toggle the
    // row back off. See utils/longPress.ts's own comment on
    // consumeLongPressClick for the full mechanism.
    const handleRowClick = (event: ReactMouseEvent) => {
      if (consumeLongPressClick(rowLongPressState)) return
      const copyTarget = (event.target as Element | null)?.closest?.(COPY_SELECTOR)
      if (copyTarget) {
        deferCopySurfaceAction(copyTarget, () => toggleSelectionScope(rowScopeIds, !rowSelected))
        return
      }
      toggleSelectionScope(rowScopeIds, !rowSelected)
    }
    const shownColumns = new Set<string>(columns.map((column) => column.key))
    const pinClass = `${PINNED_CELL} ${rowSelected || scanHit ? PINNED_BG_SELECTED : PINNED_BG}`
    // The grey line above the name: brand, barcode, and the category only while its own column is off.
    const identityLine = ['brand', 'barcode', ...(shownColumns.has('category') ? [] : ['category'])]
      .map((key) => compactMeta.find((entry) => String(entry?.key) === key))
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
    const dash = <span className="text-gray-300">—</span>
    // The Category cell: the pill keeps the category's colour. renderMetaPill stringifies its label, so the copy gesture sits on a wrapper.
    const categoryPill = () => {
      const item = compactMeta.find((entry) => String(entry?.key) === 'category')
      const label = String(item?.label || '')
      if (!item || !label) return dash
      return (
        <span className="inline-flex min-w-0 max-w-full" {...copy(label)}>
          <EntityLink className="text-inherit no-underline hover:text-inherit hover:no-underline" page="products" anchor="hub:products:products" focus={{ category: label }} navigate={navigateTo} title={tr('open_product', 'Open product', 'បើកផលិតផល')}>
            {renderMetaPill({ key: 'category', label, color: typeof item.color === 'string' ? item.color : undefined, className: typeof item.className === 'string' ? item.className : undefined })}
          </EntityLink>
        </span>
      )
    }
    const identityLink = (item: (typeof identityLine)[number]) => {
      const key = String(item.key)
      const label = String(item.label || '')
      const focus = key === 'brand' ? { brand: label } : key === 'category' ? { category: label } : undefined
      return (
        <span key={key} className={`inline-flex min-w-0 ${key === 'barcode' ? 'shrink-0' : 'max-w-full'}`} {...copy(label)}>
          <EntityLink className="text-inherit no-underline hover:text-inherit hover:no-underline" page="products" anchor="hub:products:products" search={key === 'barcode' ? label : undefined} focus={focus} navigate={navigateTo} title={tr('open_product', 'Open product', 'បើកផលិតផល')}>
            <span {...getKhmerTextProps(label, key === 'barcode' ? 'whitespace-nowrap font-mono' : 'detail-scroll-text')}>{label}</span>
          </EntityLink>
        </span>
      )
    }
    const priceLockTip = canEditPrices ? undefined : tr('product_price_read_only', 'You do not have permission to change product prices. Adjust the price per sale in the cart instead.', 'អ្នកគ្មានសិទ្ធិប្ដូរតម្លៃផលិតផលទេ។ សូមកែតម្លៃក្នុងការលក់នីមួយៗនៅក្នុងកន្ត្រកជំនួសវិញ។')
    // The table never edits a supplier: it changes in the product sheet, for a user whose supplier action is on.
    const supplierLockTip = canEditSupplier ? undefined : tr('product_supplier_read_only', 'You do not have permission to change the supplier.', 'អ្នកគ្មានសិទ្ធិប្ដូរអ្នកផ្គត់ផ្គង់ទេ។')
    const promotionLine = promotion.active && !shownColumns.has('discount') ? (
      <div className="mt-0.5 text-[10px] font-semibold text-rose-600 dark:text-rose-300">
        {String(p.discount_label || tr('discounts', 'Discounts'))} {priceText(fmtUSD, promotion.applied_price_usd)}
      </div>
    ) : null
    const renderDataCell = (column: ProductColumn): ReactNode => {
      switch (column.key) {
        case 'category': return categoryPill()
        case 'stock': return (
          <ProductStockCell
            qty={qty}
            qtyClassName={stockStatusTextClass}
            unitChip={p.unit ? (
              <EntityLink className="text-inherit no-underline hover:text-inherit" page="products" anchor="hub:products:products" focus={{ unit: String(p.unit) }} navigate={navigateTo} title={tr('open_unit_products', 'Open products using this unit', 'បើកផលិតផលដែលប្រើឯកតានេះ')}>
                <span {...getKhmerTextProps(String(p.unit), 'whitespace-nowrap')}>{String(p.unit)}</span>
              </EntityLink>
            ) : null}
            model={buildStockCellModel(p, { branchFilter, selectedBranchName: selectedBranchName ? String(selectedBranchName) : '', soleBranchName })}
            totalLabel={t('total')}
            inactiveLabel={t('inactive')}
          />
        )
        case 'price': return (
          <ProductPriceStack usd={sellingUsd} wholesaleUsd={wholesaleUsd} khr={Number(p.selling_price_khr || 0)} wholesaleKhr={Number(p.wholesale_price_khr || 0)} fmtKHR={fmtKHR} wholesaleLabel={tr('wholesale_title', 'Wholesale', 'បោះដុំ')} lockTip={priceLockTip} fmtUSD={fmtUSD}>{promotionLine}</ProductPriceStack>
        )
        case 'supplier': return <ProductSupplierCell supplier={p.supplier || undefined} lockTip={supplierLockTip} tr={tr} navigateTo={navigateTo} />
        case 'cost': return (
          // The cost opens its own calculation, straight from the list (owner,
          // 25 Sep 2026). The row opens the product on the RELEASE of a press
          // (utils/longPress.ts), so the button stops the whole press -- the
          // same four stoppers the thumbnail carries -- not just the click.
          <button
            type="button"
            className="block w-full cursor-pointer text-right decoration-dotted underline-offset-2 hover:underline focus:outline-none focus-visible:underline"
            title={t('cost_breakdown_title') || 'Calculated cost price'}
            onMouseDown={(event) => event.stopPropagation()}
            onMouseUp={(event) => event.stopPropagation()}
            onTouchStart={(event) => event.stopPropagation()}
            onTouchEnd={(event) => event.stopPropagation()}
            onClick={(event) => { event.stopPropagation(); openCostFloat(p) }}
          >
            <span className="block font-medium text-red-700 dark:text-red-400">{costUsd === null ? '—' : fmtUSD(costUsd)}</span>
            {p.cost_needs_review === true ? <span className="block text-xs text-amber-700 dark:text-amber-400">{tr('merge_cost_needs_review', 'Cost needs review')}</span> : null}
          </button>
        )
        case 'margin': return costUsd !== null && marginUsd !== null && marginPct !== null && sellingUsd > 0
          ? <div><div className={`font-medium text-xs ${marginUsd >= 0 ? 'text-blue-600 dark:text-blue-400' : 'text-yellow-600'}`}>{fmtUSD(marginUsd)}</div><div className="text-xs text-blue-500/80 dark:text-blue-400/80">{marginPct.toFixed(1)}%</div></div>
          : <span className="text-gray-300">N/A</span>
        case 'sku': return p.sku ? <span className="detail-scroll-text font-mono text-xs text-indigo-700 dark:text-indigo-200">{p.sku}</span> : dash
        case 'discount': return promotion.active ? <ProductDiscountBadge product={p} promotion={promotion} fmtUSD={fmtUSD} label={tr('discounts', 'Discounts', 'Discounts')} /> : dash
        case 'lots': return <ProductBatchPreview product={p} branchId={branchFilter} tr={tr} compact />
        case 'lowStock': return p.low_stock_threshold === null || p.low_stock_threshold === undefined || p.low_stock_threshold === '' ? dash : <span className="tabular-nums">{String(p.low_stock_threshold)}</span>
        case 'description': return p.description ? <span className="detail-scroll-text text-xs text-gray-600 dark:text-gray-300" title={p.description}>{p.description}</span> : dash
        case 'updated': return <span className="tabular-nums text-xs text-gray-500">{fmtDate(p.updated_at)}</span>
        default: return null
      }
    }
    const dataCellClass = (column: ProductColumn) => {
      const locked = isProductColumnLocked(column, { canEditPrices, canEditSupplier })
      const tone = column.key === 'cost' ? ' col-highlight-red' : column.key === 'price' && !locked ? ' col-highlight-green' : ''
      return `overflow-hidden px-3 py-2 ${column.align === 'right' ? 'text-right' : 'text-left'}${tone}`
    }
    return (
      <tr
        key={productId}
        data-product-jump-id={productId}
        // The row's own click IS the surface here: it opens the product, or
        // toggles selection once select mode is live. `data-clickable` is how
        // this app already declares that (the dense tables in Stock Changes,
        // Stock-in Sessions, Returns and Fees all carry it), and the shared
        // text-affordance controller reads it to decide whether a copyable
        // value inside the row may take that click. It may not. Declaration
        // only: the CSS keyed on this attribute is scoped to
        // `.dense-data-table`, which this table is not.
        data-clickable="true"
        data-scan-hit={scanHit ? 'true' : undefined}
        className={`table-row cursor-pointer select-none ${rowSelected ? 'bg-primary-50 dark:bg-primary-900/20' : ''}${scanHit ? ` ${SCAN_HIT_ROW_CLASS}` : ''}`}
        onClick={selectionModeActive ? handleRowClick : undefined}
        {...(selectionModeActive ? {} : longPress)}
      >
        <td className={`${selectionModeActive ? 'px-2' : 'px-0'} py-2 ${pinClass}`} style={{ left: pinnedLeft('select', selectionModeActive) }} onClick={(e) => { e.stopPropagation(); if (selectionModeActive) toggleSelectionScope(rowScopeIds, !rowSelected) }}>
          {selectionModeActive ? (
            <input
              type="checkbox"
              className="rounded"
              checked={rowSelected}
              ref={(node) => {
                if (node) node.indeterminate = !rowSelected && isSelectionScopePartiallySelected(rowScopeIds)
              }}
              onChange={(event) => toggleSelectionScope(rowScopeIds, event.target.checked)}
            />
          ) : null}
        </td>
        {/* A grouped CHILD row shows no image.
            A name group is ONE product and carries ONE set of photos, drawn
            once on the group header by renderGroupThumbnail -- repeating it
            per child implies each row has its own, which is exactly the
            model the group replaced.
            renderMobileProductCard already did this; the desktop TABLE row
            did not, which is why the duplicate thumbnails and the resulting
            ragged left edge only appeared on large screens.
            The cell itself still renders (a <td> has to exist for the column
            to line up) -- it is the image inside that is dropped, so every
            child row's name starts at exactly the same x as the group
            title's. */}
        {/* The "waiting for review" tag (owner, 13 Oct 2026: a mini tag in the
            empty margin, taking no space) lives in THIS cell's 8px start gutter,
            top-left of the thumbnail, for standalone and grouped child rows
            alike: a child's image cell is empty, but it is still the column the
            tag sits in, so the tag lines up down the whole table and the name
            cell is left exactly as it was. `relative` is on the cell with or
            without a tag, so the tag never changes the cell's box; it only
            reads the shared store, so the memoised row does not re-render when
            the pending list changes. */}
        <td className={`px-2 py-2 ${pinClass}`} style={{ left: pinnedLeft('image', selectionModeActive) }}>
          <PendingReviewTag section="products" entityType="product" ids={rowScopeIds} className="-left-px top-1" />
          {indented ? null : (
            <button
                type="button"
                className={`block rounded-lg ${thumbnailState.hasImage ? 'cursor-zoom-in' : 'cursor-default'}`}
                aria-label={thumbnailState.hasImage ? `${tr('view_image', 'View image')}: ${productName}` : productName}
                aria-disabled={!thumbnailState.hasImage}
                onMouseDown={(event) => event.stopPropagation()}
                onMouseUp={(event) => event.stopPropagation()}
                onTouchStart={(event) => event.stopPropagation()}
                onTouchEnd={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation()
                  if (thumbnailState.hasImage) openLightbox(thumbnailState.gallery, 0, productName)
                }}
              >
                {thumbnailState.hasImage
                  ? <ProductImg src={thumbnailState.thumbnail} alt={productName} className="h-12 w-12 rounded-lg bg-slate-50 object-contain p-0.5 cursor-zoom-in hover:ring-2 hover:ring-primary-400 dark:bg-slate-800" />
                  : <ProductImagePlaceholder className="h-12 w-12 rounded-lg" compact />}
              </button>
          )}
        </td>
        {/* Name rail (col 3): child rows align EXACTLY with the group
            title -- no text indent. A child row leaves its image cell empty
            (see the image <td> above), and that empty image column is what
            visually sets the group title's thumbnail apart from its
            children, so an extra text indent on top would double the
            offset. The category band sits one column LEFT of this, on the
            image rail (see ProductsListSurface's geometry note). */}
        <td className={`${ROW_TEXT_GUTTER} py-2 ${pinClass}`} style={{ left: pinnedLeft('name', selectionModeActive) }}>
          {/* Name cell previously forced align-top on the <td> itself, so
              a row with no meta pills (the common case) sat pinned to the
              top of the row instead of vertically centered like every
              other cell (image, cost, selling, margin, stock all default-
              center) -- reported as the name reading "much higher" than
              the thumbnail next to it. Centering now happens on the whole
              block (pills + name together, via this wrapping flex column)
              instead of on the <td>, so a row WITH pills still stacks them
              above the name correctly, it just centers as one unit
              vertically within the row rather than pinning to the top. */}
          <div className="flex min-h-10 flex-col justify-center">
            {identityLine.length ? (
              <div data-product-identity className="flex min-w-0 flex-wrap gap-x-2 text-[11px] leading-4 text-gray-500 dark:text-gray-400">
                {identityLine.map((item) => identityLink(item))}
              </div>
            ) : null}
            <div className="flex min-w-0 items-center gap-1.5">
              {/* Product names wrap into two lines; the shared rail keeps the remaining text reachable. */}
              <div {...getKhmerTextProps(productName, 'min-w-0 font-bold text-gray-900 dark:text-white')} {...copy(productName)}>
                {/* No link here (owner, 25 Sep 2026): the name opens the product sheet
                    through the row, like every other bare part of the row. A link that
                    filtered the list by this name made the name the one region that did
                    something different from its row. */}
                <ProductNameRail name={productName} />
              </div>
              {p.__unmergedTwin && !dupInfo ? <UnmergedTwinTag label={tr('product_duplicate_badge', 'Duplicate')} hint={unmergedTwinHint(t, canMergeDuplicates)} /> : null}
            </div>
            {dupInfo ? (
              <DuplicateResolverControl
                tr={tr}
                memberCount={dupInfo.members.length}
                busy={dupResolverBusyKey === dupInfo.key}
                disabled={!canMergeDuplicates}
                onKeepThis={() => void handleDuplicateKeepThis(Number(productId), dupInfo)}
                onKeepBoth={() => void handleDuplicateKeepBoth(dupInfo)}
              />
            ) : null}
          </div>
        </td>
        {/* One cell per chosen column, in the column list's own order, so the
            body can never disagree with the header or the <colgroup>. */}
        {columns.map((column) => {
          const locked = isProductColumnLocked(column, { canEditPrices, canEditSupplier })
          return (
            <td key={column.key} data-column={column.key} aria-readonly={locked ? true : undefined} className={dataCellClass(column)}>
              {renderDataCell(column)}
            </td>
          )
        })}
      </tr>
    )
}

/** Memoized: see the file-level comment above ProductRowCtx. */
const ProductDesktopRow = memo(ProductDesktopRowComponent)

// Two lines by height, so the floated count badge takes the first line's corner only.
const CORNER_NAME_STYLE = { display: 'block', maxHeight: '2lh' }

function ProductMobileCardComponent({ product: p, indented = false, ctx }: { product: ProductRecord; indented?: boolean; ctx: ProductRowCtx }) {
  const canViewCosts = canViewAcquisitionCosts(useProductsApp().user)
  const {
    branchFilter, branchNameById, copy, exchangeRate, fmtKHR, fmtUSD,
    getBranchQty, getBranchSummaryLabel, getBrandColor, getLongPressState,
    isSelectionScopeFullySelected, isSelectionScopePartiallySelected, openLightbox,
    promotionRules, lowStockConfig, renderUnitChip, selectionModeActive,
    t, toggleSelectionScope, tr, exactDuplicateIndex, dupResolverBusyKey,
    canMergeDuplicates, handleDuplicateKeepThis, handleDuplicateKeepBoth, navigateTo,
    setDetailProduct, openCostFloat, scanHitId,
  } = ctx
    const productId = p.id ?? 0
    const scanHit = scanHitId !== null && p.id === scanHitId
    const productName = String(p.name || '')
    const brandName = String(p.brand || '')
    const barcode = String(p.barcode || '')
    const sellingUsd = Number(p.selling_price_usd || 0)
    // Same re-point as the desktop row: the "VIP" tier is deleted (2026-09-04
    // ruling) and wholesale_price_usd now carries the number it used to.
    const wholesaleUsd = Number(p.wholesale_price_usd || 0)
    const unitName = typeof p.unit === 'string' ? p.unit : undefined
    const {
      branchSummaryLabel,
      selectedBranchName,
      promotion,
      costUsd,
      qty,
      stockStatusTextClass,
    } = buildProductRowDisplayState(p, {
      branchFilter,
      branchNameById,
      exchangeRate,
      getBranchQty,
      getBranchSummaryLabel,
      t,
      promotionRules,
      lowStock: lowStockConfig,
    })
    const thumbnailState = buildProductThumbnailState(p)
    const rowScopeIds = p.__mergedProductIds?.length ? p.__mergedProductIds : [productId]
    const rowSelected = isSelectionScopeFullySelected(rowScopeIds)
    // Exact duplicate? -> suppress click-to-detail, show the inline resolver
    // (same rule as renderDesktopProductRow; user spec item #3).
    const dupInfo = findRowDuplicateInfo(exactDuplicateIndex, productId, rowScopeIds)

    // Grouped child rows (indented) share the group's single merged card
    // (wrapper rendered by ProductsListSurface) instead of each getting its
    // own boxed "card" -- a thin top divider separates rows within the
    // group instead, matching Inventory's mobile grouped-row treatment
    // (InventoryProductsSurface.tsx) for parity between the two pages.
    // Ungrouped single products are untouched, still their own card.
    // `relative` on both shapes is the container the "waiting for review" tag
    // is positioned in (below); it adds no box and no stacking context.
    const rowClassName = indented
      ? `relative min-w-0 max-w-full cursor-pointer select-none border-t border-gray-100 px-3 py-2.5 dark:border-gray-800 ${rowSelected ? 'ring-1 ring-primary-400 bg-primary-50/70 dark:bg-primary-900/20' : ''}`
      : `card relative min-w-0 max-w-full cursor-pointer select-none px-3 py-2.5 ${rowSelected ? 'ring-1 ring-primary-400 bg-primary-50/70 dark:bg-primary-900/20' : ''}`

    // Same long-press/select-mode rules as renderDesktopProductRow -- see
    // its comment for the full reasoning. Not a hook; shares the same
    // per-row-id timer-slot Map (a row's product id is the same whether
    // it's rendered on the desktop table or here).
    const rowLongPressState = getLongPressState(Number(productId))
    const longPress = createLongPressHandlers(rowLongPressState, {
      disabled: selectionModeActive,
      reportControlTaps: true,
      onLongPress: () => toggleSelectionScope(rowScopeIds, true),
      onClick: (target) => {
        if (dupInfo) return
        const copyTarget = (target as Element | null)?.closest?.(COPY_SELECTOR)
        if (copyTarget) {
          deferCopySurfaceAction(copyTarget, () => setDetailProduct(p))
          return
        }
        if ((target as Element | null)?.closest?.('button, a[href], input, select, textarea, label, summary')) return
        setDetailProduct(p)
      },
    })
    // Same ghost-click guard as renderDesktopProductRow -- see its
    // comment and utils/longPress.ts's consumeLongPressClick for why
    // this is needed, not just belt-and-suspenders.
    const handleRowClick = (event: ReactMouseEvent) => {
      if (consumeLongPressClick(rowLongPressState)) return
      const copyTarget = (event.target as Element | null)?.closest?.(COPY_SELECTOR)
      if (copyTarget) {
        deferCopySurfaceAction(copyTarget, () => toggleSelectionScope(rowScopeIds, !rowSelected))
        return
      }
      toggleSelectionScope(rowScopeIds, !rowSelected)
    }

    const batchCount = Number((p as { batch_count?: number }).batch_count || 0)
    const countBadge = batchCount > 0 ? (
      <span className="float-right ml-2 flex">
        <span
          className="inline-flex shrink-0 items-center rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold leading-[0.875rem] text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
          title={`${batchCount} ${t('batches') || 'received dates'}`}
        >
          {batchCount}
        </span>
      </span>
    ) : null

    return (
      <div
        key={productId}
        data-product-jump-id={productId}
        // Same declaration as renderDesktopProductRow -- see its comment.
        data-clickable="true"
        data-scan-hit={scanHit ? 'true' : undefined}
        className={scanHit ? `${rowClassName} ${SCAN_HIT_CARD_CLASS}` : rowClassName}
        onClick={selectionModeActive ? handleRowClick : undefined}
        {...(selectionModeActive ? {} : longPress)}
      >
        {/* No indent wrapper here anymore -- grouped (indented) rows already
            read as "part of the group" from the shared card/divider treatment
            above (see rowClassName just above: a plain top border between
            rows sharing one card, vs. a standalone product's own separate
            `card`). An extra left-padding indent on top of that was
            redundant, and it also meant a child row's text started to the
            right of the group title above it instead of lining up with it. */}
        {/* The "waiting for review" tag sits in the card's 12px start gutter,
            beside the thumbnail (not over it: the discount badge keeps the
            thumbnail's top-right). A grouped child card has no thumbnail and
            uses the same gutter. Out of the flow, so neither card shape grows. */}
        <PendingReviewTag section="products" entityType="product" ids={rowScopeIds} className="left-px top-1" />
        <div className="flex min-w-0 items-start gap-3">
          {selectionModeActive ? (
            <input
              type="checkbox"
              className="rounded mt-1 flex-shrink-0 cursor-pointer"
              checked={rowSelected}
              ref={(node) => {
                if (node) node.indeterminate = !rowSelected && isSelectionScopePartiallySelected(rowScopeIds)
              }}
              onChange={(e) => { e.stopPropagation(); toggleSelectionScope(rowScopeIds, e.target.checked) }}
              onClick={(e) => e.stopPropagation()}
            />
          ) : null}
          {/* Child rows under a group lose the image slot entirely now --
              not just a shrunk spacer -- per explicit follow-up direction
              on the Aug 19 2026 "Image 1" note (Part 208 had only shrunk
              this to a slim w-3 spacer; that still reserved dead space for
              an image that will never show here, since the group header's
              renderGroupThumbnail already shows one unified image for the
              whole name-group). Skipping the wrapper `<div>` outright
              (rather than rendering it empty) lets the parent's gap-3
              close the space up instead of leaving a gap-sized empty box. */}
          {indented ? null : (
            // A compact fixed square keeps every card's image footprint equal.
            // The former self-stretch/min-h-[5rem] slot let image content set
            // the card height, producing visibly uneven rows.
            <button
              type="button"
              className="relative flex-shrink-0 self-stretch rounded-xl text-left"
              aria-label={thumbnailState.hasImage ? `${tr('view_image', 'View image')}: ${productName}` : productName}
              aria-disabled={!thumbnailState.hasImage}
              onMouseDown={(event) => event.stopPropagation()}
              onMouseUp={(event) => event.stopPropagation()}
              onTouchStart={(event) => event.stopPropagation()}
              onTouchEnd={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                if (thumbnailState.hasImage) openLightbox(thumbnailState.gallery, 0, productName)
              }}
            >
              {thumbnailState.hasImage
                ? <ProductImg src={thumbnailState.thumbnail} alt={productName} className="h-12 w-12 rounded-xl bg-slate-50 object-contain p-0.5 cursor-zoom-in dark:bg-slate-800" />
                : <ProductImagePlaceholder className="h-12 w-12 rounded-xl" />}
              <ProductDiscountBadge product={p} promotion={promotion} fmtUSD={fmtUSD} label={tr('discounts', 'Discounts')} overlay />
            </button>
          )}
          <div className="flex-1 min-w-0">
            {/* Product names wrap into two lines; the shared rail keeps the remaining text reachable. */}
            <div {...getKhmerTextProps(productName, 'min-w-0 text-sm font-semibold text-gray-900 dark:text-white')} {...copy(productName)}>
              {/* No link here (owner, 25 Sep 2026): the name opens the product sheet
                  through the row, like every other bare part of the row. A link that
                  filtered the list by this name made the name the one region that did
                  something different from its row. */}
              {/* The batch count is a small YELLOW badge in the first line's corner
                  (user, Aug 30); the name's second line runs under it (owner, 24 Dec). */}
              <ProductNameRail name={productName} corner={countBadge} style={countBadge ? CORNER_NAME_STYLE : undefined} />
            </div>
            {/* min-h matches one chip's height (text-[10px] line ~15px +
                py-0.5 = 19px) so a product with NO barcode/brand keeps the
                price/qty line at the same vertical spot as its neighbours
                instead of the row sliding up into the gap (user, Aug 30:
                "instead of moving the price and quantity row just keep it
                constant there"). */}
            <div className="mt-0.5 flex min-h-[1.1875rem] flex-wrap gap-1">
              {p.__unmergedTwin && !dupInfo ? <UnmergedTwinTag label={tr('product_duplicate_badge', 'Duplicate')} hint={unmergedTwinHint(t, canMergeDuplicates)} /> : null}
              {/* Small-screen default card shows the BARCODE here in place of
                  the category (user, Aug 29: "hide the category inside the
                  details ... replace the outside with barcode"). Category is
                  one tap away in the detail view; a scannable code is more
                  useful on the card face. Brand stays. */}
              {barcode ? (
                <span
                  className="inline-flex shrink-0 whitespace-nowrap rounded bg-slate-100 px-1 py-0.5 font-mono text-[10px] tracking-tight text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                  {...copy(barcode)}
                  title={barcode}
                >
                    <EntityLink className="text-inherit no-underline hover:text-inherit hover:no-underline" page="products" anchor="hub:products:products" search={barcode} navigate={navigateTo} title={tr('open_product', 'Open product', 'បើកផលិតផល')}>{barcode}</EntityLink>
                </span>
              ) : null}
              {brandName ? (
                <span
                  className={`inline-block max-w-[4.5rem] detail-scroll-text rounded px-1 py-0.5 text-[10px] font-medium sm:max-w-[6rem] ${getBrandColor(brandName) ? '' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}
                  style={getBrandColor(brandName) ? {
                    background: getBrandColor(brandName),
                    color: getContrastingTextColor(getBrandColor(brandName)),
                  } : undefined}
                  {...copy(brandName)}
                  title={brandName}
                >
                  <EntityLink className="text-inherit no-underline hover:text-inherit hover:no-underline" page="products" anchor="hub:products:products" search={brandName} navigate={navigateTo} title={tr('open_product', 'Open product', 'បើកផលិតផល')}>{brandName}</EntityLink>
                </span>
              ) : null}
              {selectedBranchName || branchSummaryLabel ? (
                <span data-product-branch-summary className="inline-flex min-w-0 max-w-full items-center gap-1 rounded bg-cyan-50 px-1.5 py-0.5 text-[10px] font-semibold leading-relaxed text-cyan-700 dark:bg-cyan-900/30 dark:text-cyan-200">
                  <span className="min-w-0 break-words">{selectedBranchName ? `${selectedBranchName}: ${qty || 0}` : branchSummaryLabel}</span>
                </span>
              ) : null}
            </div>
            {/* Price/stock lines moved in here, inside the same flex-1 column
                as the name/category/brand above it, instead of living as a
                sibling block with its own hand-tuned `pl-[5.35rem]` meant to
                eyeball-match the image width + gap. That fixed value didn't
                actually match the flex layout's real offset, so this line
                sat further right than the category/brand row above it. Being
                a normal child of the same column means it now lines up
                exactly, with no hardcoded offset to keep in sync by hand.

                ONE row, only one row (user, Aug 28 2026, with a screenshot
                of the two-row card): every price AND the stock qty share a
                single line. This SUPERSEDES the earlier "selling price
                should get its own row" split from the Aug-25 backlog --
                the user saw the split live and rejected it, so don't
                re-split without a fresh ask. Selling (green) leads and
                keeps its bigger weight so it still reads first; special/
                discount figures ride beside it; then cost (red) and the
                status-colored qty+unit, "|"-separated like before.

                N36 (owner, Sep 6 2026): "the qty unit is being pushed to next
                row if selling price, wholesale price, cost price is fully
                there. 2 digits, if 3 even worse ... keep it visible compact
                one line." flex-wrap WAS the overflow protection, and at 375px
                with three full prices it is what fires -- see the width
                arithmetic on `.price-strip` in styles/main.css. The row is
                now nowrap and pays for it in divider blanks and one step of
                digit size (tabular-nums, tighter tracking) rather than in a
                second line; no value is dropped or hidden. */}
            <div className="price-strip mt-1">
              <span className="font-semibold text-green-700 dark:text-green-400">{shownPrice(fmtUSD, fmtKHR, sellingUsd, Number(p.selling_price_khr || 0))}</span>
              {wholesaleUsd > 0 ? (
                // The wholesale price (wholesale_price_usd). This used to read
                // special_price_usd and be labelled "VIP"; the 2026-09-04
                // ruling established that tier was never a VIP price and
                // deleted it, so the card shows the same figure -- migration
                // 0111 moved the values across -- as wholesale. On the
                // small-screen default
                // card it shows as JUST the number, colour-coded (primary/blue)
                // with no text label -- the colour distinguishes it from selling
                // (green) and cost (red) on this compact one-line price row
                // (user, Aug 29 2026). A "|" separates it from the selling price
                // beside it, matching the cost/qty dividers on this same row
                // (user, Aug 31). The desktop table row keeps its own labelling.
                <>
                  <span className="price-strip-divider text-gray-300 dark:text-gray-600">|</span>
                  <span className="font-medium text-primary-700 dark:text-primary-400">
                    {priceText(fmtUSD, wholesaleUsd)}
                  </span>
                </>
              ) : null}
              {promotion.active ? (
                <span className="font-medium text-rose-600 dark:text-rose-300">
                  {String(p.discount_label || tr('discounts', 'Discounts'))} {priceText(fmtUSD, promotion.applied_price_usd)}
                </span>
              ) : null}
              {/* Same as the desktop cost cell: the cost opens its calculation,
                  and the button owns the whole press so the card does not also
                  open the product sheet underneath it. The divider before it
                  belongs to it: without cost access neither renders, so the
                  strip reads "$5.00 | 12 pcs", never "$5.00 | | 12 pcs". */}
              {canViewCosts ? (
                <>
                <span className="price-strip-divider text-gray-300 dark:text-gray-600">|</span>
                <button
                  type="button"
                  className="text-red-600 decoration-dotted underline-offset-2 hover:underline focus:outline-none focus-visible:underline"
                  title={t('cost_breakdown_title') || 'Calculated cost price'}
                  onMouseDown={(event) => event.stopPropagation()}
                  onMouseUp={(event) => event.stopPropagation()}
                  onTouchStart={(event) => event.stopPropagation()}
                  onTouchEnd={(event) => event.stopPropagation()}
                  onClick={(event) => { event.stopPropagation(); openCostFloat(p) }}
                >
                  {costUsd === null ? '—' : fmtUSD(costUsd)}
                </button>
                </>
              ) : null}
              <span className="price-strip-divider text-gray-300 dark:text-gray-600">|</span>
              {/* Colored by stock status (red/yellow/green) instead of the
                  separate "In"/"Low"/"Out" badge this row used to show up
                  in its header line -- see stockStatusTextClass above. */}
              <span className={withKhmerTextClass(unitName, `price-strip-qty inline-flex items-center font-medium ${stockStatusTextClass}`)}>{String(qty || 0)}{renderUnitChip(unitName)}</span>
            </div>
            {canViewCosts && p.cost_needs_review === true ? <div className="mt-1 break-words text-xs text-amber-700 dark:text-amber-400">{tr('merge_cost_needs_review', 'Cost needs review')}</div> : null}
            <ProductBatchPreview product={p} branchId={branchFilter} tr={tr} compact />
            {/* Description is intentionally NOT shown on the small-screen list
                card (user, Sep 1 2026: "only hide in the default view, keep it
                in click-to-view details") -- it stays available in the product
                detail modal opened on tap (ProductDetailModal). */}
            {dupInfo ? (
              <DuplicateResolverControl
                tr={tr}
                memberCount={dupInfo.members.length}
                busy={dupResolverBusyKey === dupInfo.key}
                disabled={!canMergeDuplicates}
                onKeepThis={() => void handleDuplicateKeepThis(Number(productId), dupInfo)}
                onKeepBoth={() => void handleDuplicateKeepBoth(dupInfo)}
              />
            ) : null}
          </div>
        </div>
      </div>
    )
}

/** Memoized: see the file-level comment above ProductRowCtx. */
const ProductMobileCard = memo(ProductMobileCardComponent)

function ProductsFullEditor() {
  const { can, t, user, settings, notify, fmtUSD, fmtKHR, usdSymbol, khrSymbol, exchangeRate, getPermissionTier, hasPermission, navigateTo } = useProductsApp()
  const canViewCosts = canViewAcquisitionCosts(user)
  const seesSupplier = canViewSupplier(user)
  const canEditCosts = canEditAcquisitionCosts(user)
  // Settings > Stock Alerts. One config for the badges on every row, the Low
  // filter pill and the same-page re-filter -- so the pill and the badge can
  // never disagree about which rows are low.
  const lowStockConfig = useLowStockConfig()
  // Per-action gates for this page's toolbar. Resolved once here rather
  // than inline in the JSX so the header block below stays readable and
  // every control's rule is visible in one place. See
  // utils/permissionActions.ts for what each action maps to server-side.
  const canAddProduct = can('products', 'add')
  const canImportProducts = can('products', 'import')
  const canExportProducts = can('products', 'export')
  const canManageLookups = can('products', 'manage_lookups')
  const canMergeDuplicates = can('products', 'merge_duplicates')
  const canRemoveProduct = can('products', 'delete')
  // Edit product opens the product form, so every way into the form from a list (the detail's Edit, the group menu's Add image) needs
  // it: PUT /api/products/:id answers 403 without it. A Review-tier role keeps it -- its edit is queued for approval.
  const canEditProduct = can('products', 'edit')
  // Bulk delete is its own switch (Refused, never queued -- utils/permissionActions.ts). Its row `requires` Delete, so this one can() answers both:
  // the Worker's bulk job (POST /bulk-delete-jobs, above BULK_DELETE_JOB_THRESHOLD rows) reads Bulk delete and Delete, and a smaller
  // selection is deleted row by row, which needs Delete. No Delete or no Bulk delete: no bulk Delete.
  const canBulkDeleteProducts = can('products', 'bulk_delete')
  // Add variant creates a product row, so the Worker (POST /variant) demands the variant action AND Add. The variant row lists Add as
  // a requirement (utils/permissionActions.ts), so this one can() answers both: Add alone (the old gate) is not enough.
  const canAddVariant = can('products', 'variant')
  // Moving a product's stock to another branch posts to POST /api/branches/transfer, which reads branches:transfer.
  const canTransferBranchStock = can('branches', 'transfer')
  const canZeroQuantityCleanup = can('products', 'zero_qty_cleanup')
  // Same action the per-product image uploader is gated on: wiring photos
  // in bulk is the same authority as attaching one by hand, just applied
  // across the catalog. The backend gates /wire-images on exactly this
  // (getActionTier(user, 'products', 'image')), so hiding the entry for
  // anyone else keeps the menu honest instead of offering a 403.
  const canWireImages = can('products', 'image')
  // The Add menu's stock flows write through the Inventory adjust/receive
  // kernels, so they gate on the SAME action the Branches-page adjust and
  // fast stock-in check -- not on products:add.
  const canAdjustInventoryStock = can('inventory', 'adjust')
  const canViewInventory = can('inventory', 'view')
  // The Worker gates PUT /api/inventory/reasons on the same action.
  const canEditStockReasons = can('inventory', 'edit_reasons')
  const { syncChannel } = useProductsSync()
  const productApi = getProductApi()
  const isActive = useIsPageActive('products')
  const syncChannelName = String(syncChannel?.channel || '')
  const syncChannelReason = String(syncChannel?.reason || '')
  const syncChannelSource = String(syncChannel?.source || '')
  const syncChannelTs = Number(syncChannel?.ts || 0)
  const isKhmer = /[\u1780-\u17FF]/.test(t('cancel') || '')
  const cleanFallback = useCallback((fallbackEn: string, fallbackKm?: string) => {
    const candidate = fallbackKm || fallbackEn
    return isBrokenLocalizedString(candidate)
      ? fallbackEn
      : candidate
  }, [])
  const tr = useCallback((key: string, fallbackEn = key, fallbackKm = fallbackEn): string => {
    const value = t(key)
    if (value && value !== key && !isBrokenLocalizedString(value)) return value
    return isKhmer ? cleanFallback(fallbackEn, fallbackKm) : fallbackEn
  }, [cleanFallback, isKhmer, t])
  const [products,     setProducts]     = useState<ProductRecord[]>([])
  // True when the loaded page answered ranked ids from the shared search
  // index (G37): the server returned exactly the match set, typos included,
  // so the page re-filter must not re-match it with the older rules.
  const [productsRanked, setProductsRanked] = useState(false)
  // The search-params key (productSearchParamsKey) the loaded page was answered for: a scan's "no such barcode"
  // waits for the page that answers that scan, not the query before it.
  const [answeredSearchKey, setAnsweredSearchKey] = useState('')
  const [categories,   setCategories]   = useState<LookupRecord[]>([])
  const [units,        setUnits]        = useState<LookupRecord[]>([])
  const [branches,     setBranches]     = useState<BranchRecord[]>([])
  const [branchFilter, setBranchFilter] = useState('all')
  const [stockFilter,  setStockFilter]  = useState('all') // all | in_stock | low | out
  const [groupFilter, setGroupFilter] = useState('all') // all | group | standalone
  // Comma-joined multi-value string (matches catFilter/brandFilter/
  // supplierFilter's shape), not a plain 'all'/single-value string --
  // several issue keys can be selected at once, OR'd together. See
  // IssuesFilterOptions.tsx and searchMatch.ts's ISSUE_STATE_KEYS.
  const [issueFilter, setIssueFilter] = useState('all')
  // G1 promo filter: '' /'all' | 'promoted' | 'discounted' | 'rules' | 'rule:<id>'
  const [promoFilter, setPromoFilter] = useState('all')
  // 9.2: 'all' | 'auto' -- server-side facet over auto_merged_count.
  const [mergedFilter, setMergedFilter] = useState('all')
  // OFF by default, and deliberately so. Collapsing a same-name group down to
  // its rows that still have stock made a genuinely out-of-stock row
  // impossible to find, open, edit or restock from this page whenever it
  // shared a name group -- a data-visibility removal with no way to see what
  // went. It is now an explicit choice inside the FilterMenu ("Rows" ->
  // "Hide out-of-stock rows"), and every group it shortens says how many rows
  // it hid.
  const [hideZeroStockRows, setHideZeroStockRows] = useState(false)
  const [promotionRules, setPromotionRules] = useState<PromotionRule[]>([])
  // Y15: the page is chip-sectioned like Promotions -- a switcher in the
  // header flips between the product listing and the Stock Changes ledger,
  // which used to be a folded card at the bottom of the same scroll.
  //
  // N7: the section list now comes from getHubDestinations('products'), the
  // same table the compact home sheet reads, so the sheet can never offer a
  // section this page would refuse to render (and vice versa). The active
  // section rides useHubSection like every other hub page: a tap commits
  // through the guarded navigateTo, the URL anchor identifies the body, and
  // a section chosen in the compact sheet lands here instead of dropping the
  // page back on its default section.
  const productSectionTabs = useMemo(
    () => getHubDestinations('products', { getPermissionTier, hasPermission, can }),
    [getPermissionTier, hasPermission, can],
  )
  const productSectionIds = useMemo(() => productSectionTabs.map((section) => section.id), [productSectionTabs])
  const [activeProductSection, setActiveProductSection] = useHubSection<'products' | 'stock_changes' | 'stock_in_sessions' | 'duplicates'>('products', 'products', productSectionIds, navigateTo)
  // The compact home sheet owns section switching in "pages" mode, so the
  // page must not draw a second row there -- the same rule HubSectionNav
  // applies for the six hubs that delegate their row to it.
  const layeredSectionNav = useLayeredSectionNav(settings?.ui_mobile_section_nav)
  // Stock Changes section's header-row actions (Adjust menu + ledger export),
  // registered up by StockChangeSection so they render on THIS page's header
  // row beside info/History/Manage (user, Aug 31). null when that section is
  // not mounted, so the header controls disappear with it.
  const [ledgerActions, setLedgerActions] = useState<StockChangeHeaderActions | null>(null)
  const clearFiltersRef = useRef(() => {})
  const productWorkIntentRef = useRef({ revision: 0, modal: null as ProductModalMode, stockSession: false })
  const [stockSession, setStockSessionState] = useState<ProductsStockSession | null>(null)
  const setStockSession = useCallback((next: ProductsStockSession | null) => {
    productWorkIntentRef.current.revision++
    productWorkIntentRef.current.stockSession = Boolean(next)
    setStockSessionState(next)
  }, [])
  const [reasonsManagerOpen, setReasonsManagerOpen] = useState(false)
  // Dashboard stock-card drills land HERE now (the Branches hub's redundant
  // Products slice was removed, Aug 31): BranchesHubPage forwards the old
  // inventory-focus payload as this key, carrying the stock filter.
  useEffect(() => {
    if (!isActive || typeof window === 'undefined') return
    const consumeFocus = () => {
      // Touching window.sessionStorage throws where site data is blocked
      // (iOS Safari "Block All Cookies"), and this runs on every activation
      // of the page. Guarded like the twin handoff in BranchesHubPage.tsx:
      // no queued focus just leaves the current view state alone.
      let raw: string | null = null
      try { raw = window.sessionStorage.getItem('bos:dashboard:products-focus') } catch { return }
      if (!raw) return
      try {
        const payload = JSON.parse(raw) as { stockFilter?: unknown; search?: unknown; unit?: unknown; brand?: unknown; category?: unknown }
        // A link names one product: a filter left on from before would hide it, and the list would look empty.
        if (String(payload?.search || '').trim()) clearFiltersRef.current()
        const stockState = String(payload?.stockFilter || '')
        if (stockState === 'low' || stockState === 'out' || stockState === 'in_stock') setStockFilter(stockState)
        const focusSearch = String(payload?.search || '').trim()
        if (focusSearch) setSearch(focusSearch)
        const focusUnit = String(payload?.unit || '').trim()
        if (focusUnit) setUnitFilter(focusUnit)
        const focusBrand = String(payload?.brand || '').trim()
        if (focusBrand) {
          setBrandFilter(new Set([focusBrand]))
          setSearch('')
        }
        const focusCategory = String(payload?.category || '').trim()
        if (focusCategory) {
          setCatFilter(new Set([focusCategory]))
          setSearch('')
        }
        setActiveProductSection('products')
      } catch {
        // Malformed handoff -- keep the current view state.
      } finally {
        try { window.sessionStorage.removeItem('bos:dashboard:products-focus') } catch { /* nothing to clear if the store is unusable */ }
      }
    }
    consumeFocus()
    window.addEventListener('bos:entity-focus', consumeFocus)
    return () => window.removeEventListener('bos:entity-focus', consumeFocus)
  }, [isActive])
  const [productSortDirection, setProductSortDirection] = useState<ProductSortDirection>('name_asc')
  const [search,       setSearch]       = useState('')
  // AND/OR toggle restored (Aug 20 2026), reachable from inside the Filter
  // menu now instead of as a standalone button (see
  // buildSearchModeFilterSection / productFilterSections below). AND
  // stays the default.
  const [searchMode, setSearchMode] = useState<SearchMode>('AND')
  const [productPage, setProductPage] = useState(1)
  const [productPageSize, setProductPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [productTotal, setProductTotal] = useState(0)
  // Held-stock groups the list read carried for the rows it returned (see the tagged effect).
  const [foldedTagged, setFoldedTagged] = useState<{ ids: Set<string>; items: TaggedStockRow[] } | null>(null)
  const [productFilterMeta, setProductFilterMeta] = useState<ProductFilterMeta>({ brands: [], categories: [], suppliers: [], initials: [] })
  // Horizontal A-Z filter UI removed (Aug 19 2026) -- initialFilter locked
  // to 'all' (no letter narrows the list anymore). Left in place rather
  // than ripped out: it's still read by the backend query builder,
  // countActiveProductFilters, and several dependency arrays below, same
  // "keep the plumbing, drop the setter" treatment as searchMode in Part
  // 203 -- removing it fully would touch far more surface for the same
  // end result (no active initial-letter filter, ever).
  const [initialFilter] = useState('all')
  const [selectedIds,    setSelectedIds]    = useState<Set<number>>(new Set())
  const [, setBulkEditOpen]   = useState(false)
  const [exportFieldsOpen, setExportFieldsOpen] = useState(false)
  // Which scope (Selected/Filtered/Full) the export panel currently has
  // picked -- reset to the richest available scope each time the panel
  // opens (see the onExport handler below), same default-behavior-
  // preserving intent as ExportFieldsModal's own "every field group
  // checked by default".
  const [exportScopeId, setExportScopeId] = useState<string>('visible')
  const [bulkEditMode,   setBulkEditMode]   = useState<BulkEditMode>(null)
  const [bulkEditForm,   setBulkEditForm]   = useState<BulkEditForm>({})
  const [catFilter,    setCatFilter]    = useState<Set<string>>(new Set())
  const [brandFilter,  setBrandFilter]  = useState<Set<string>>(new Set())
  const [supplierFilter, setSupplierFilter] = useState<Set<string>>(new Set())
  // Exact-match unit filter -- not exposed as its own dropdown UI (no ask
  // for one), only ever set programmatically by handleLookupReviewSelection
  // ("which products use this unit", from ManageUnitsModal). Replaces the
  // old behavior of stuffing the unit's name into the free-text `search`
  // box: now that PRODUCT_SEARCH_COLUMNS (cloudflare/src/lib/searchMatch.ts)
  // no longer includes 'unit' (search narrowed to name/sku/barcode per an
  // explicit request), that old approach would have silently emptied the
  // page. Sent to the server as the same `unit` query param
  // buildSearchFilters' generic brand/category/unit/supplier exact-match
  // loop (cloudflare/src/routes/products.ts) already reads.
  const [unitFilter,   setUnitFilter]   = useState<string>('')
  const [modal, setModalState] = useState<ProductModalMode>(null)
  const setModal = useCallback((next: ProductModalMode) => {
    productWorkIntentRef.current.revision++
    productWorkIntentRef.current.modal = next
    setModalState(next)
  }, [])
  const [selected,     setSelected]     = useState<ProductRecord | null>(null)
  // The row the open form was filled from. `selected` is re-read after a conflict; what the person saw is not.
  const openedProductRef = useRef<ProductRecord | null>(null)
  if (!selected || openedProductRef.current?.id !== selected.id) openedProductRef.current = selected
  // 10.2 invariant: this is SET at every open (openProductFormTab and the
  // toolbar Add), never trusted from a previous open. The reported bug --
  // "Edit does not auto-move sections back to Details" -- was this value
  // surviving a save: Adjust Stock set 'stock', both save-success paths
  // closed the modal without resetting it, and the next Add/Edit that
  // didn't pass a tab opened on the stale Stock section.
  const [formInitialTab, setFormInitialTab] = useState<ProductFormTab>('basic')
  // The barcode a scan-miss Create opens the product form with; null for every other way the form opens.
  const [scanCreateBarcode, setScanCreateBarcode] = useState<string | null>(null)
  const scanCreateDefaults = useMemo(() => (scanCreateBarcode ? { barcode: scanCreateBarcode } : undefined), [scanCreateBarcode])
  useEffect(() => {
    if (modal !== 'form') setScanCreateBarcode(null)
  }, [modal])
  // Minimized create flows restore here. Each modal's scoped draft repopulates
  // its own state, while this host rechecks the current action grant before it
  // reopens a write surface.
  useEffect(() => {
    const open = (kind: 'add_product' | 'create_products_session', entry: MinimizedWorkEntry | null | undefined) => {
      if (kind === 'add_product') {
        setSelected(null)
        setFormInitialTab('basic')
        setModal('form')
        return
      }
      // A session parked by the retired Add/Create Products form reopens as
      // the Stock Session, its lines converted from the old draft. An open
      // session with items keeps the chip parked and shows that session.
      if (entry && stockSessionHasItems()) {
        reparkDeniedRestore(entry)
        setStockSession({ mode: 'add' })
        return
      }
      const draftKey = entry?.draftKey || scopedWorkDraftKey('create_products_session')
      setStockSession({ mode: 'add', legacyDraft: { kind: 'create_products_session', data: readWorkDraft(draftKey)?.data ?? null } })
    }
    const restore = (kind: 'add_product' | 'create_products_session', entry: MinimizedWorkEntry | null | undefined) => {
      const payload = entry?.payload
      const sessionMode = payload?.mode === 'new' || payload?.mode === 'existing' ? payload.mode : undefined
      const rawSessionRequirements = Array.isArray(payload?.requiredPermissions) ? payload.requiredPermissions : []
      const sessionRequirements = rawSessionRequirements.filter((required): required is { permissionKey: 'products' | 'inventory'; actionKey: 'add' | 'adjust' } => (
        !!required && typeof required === 'object'
        && ((required.permissionKey === 'products' && required.actionKey === 'add')
          || (required.permissionKey === 'inventory' && required.actionKey === 'adjust'))
      ))
      const allowed = kind === 'add_product'
        ? canAddProduct
        : Boolean(entry && sessionMode && sessionRequirements.length === rawSessionRequirements.length && sessionRequirements.length
          && sessionRequirements.every((required) => can(required.permissionKey, required.actionKey)))
      if (!allowed || (entry && !canRestoreMinimizedWork(entry, can))) {
        if (entry) reparkDeniedRestore(entry)
        notify(tr('permission_denied', 'You no longer have permission for this action.', 'អ្នកលែងមានសិទ្ធិសម្រាប់សកម្មភាពនេះទៀតហើយ។'), 'error')
        return
      }
      open(kind, entry)
    }
    for (const kind of ['add_product', 'create_products_session'] as const) {
      const pending = consumePendingRestore(kind)
      if (pending) restore(kind, pending)
    }
    const onRestore = (event: Event) => {
      const detail = (event as CustomEvent).detail
      const kind = detail?.kind
      if (kind !== 'add_product' && kind !== 'create_products_session') return
      markRestoreHandled(kind)
      restore(kind, detail.entry as MinimizedWorkEntry | undefined)
    }
    window.addEventListener(RESTORE_WORK_EVENT, onRestore)
    return () => window.removeEventListener(RESTORE_WORK_EVENT, onRestore)
  }, [can, canAddProduct, notify])
  const [detailProduct,setDetailProduct]= useState<ProductRecord | null>(null)
  // The window stands beside the list, so it shows what the list shows after a reload.
  useEffect(() => {
    setDetailProduct((current) => {
      const fresh = current && products.find((row) => Number(row.id) === Number(current.id))
      return fresh && fresh !== current ? { ...current, ...fresh } : current
    })
  }, [products])
  // The list's cost cell opens the cost calculation directly (owner, 25 Sep 2026).
  const [costFloatProduct, setCostFloatProduct] = useState<ProductRecord | null>(null)
  // An adjustment parked by the retired one-product form reopens as the
  // Stock Session in its mode, with that product and its typed values.
  const restoringStockAdjustRef = useRef<MinimizedWorkEntry | null>(null)
  useEffect(() => {
    const restore = (entry: MinimizedWorkEntry | null | undefined) => {
      if (!entry) return
      if (!canAdjustInventoryStock || !canRestoreMinimizedWork(entry, can)) {
        reparkDeniedRestore(entry)
        notify(tr('permission_denied', 'You no longer have permission for this action.', 'អ្នកលែងមានសិទ្ធិសម្រាប់សកម្មភាពនេះទៀតហើយ។'), 'error')
        return
      }
      const draftKey = entry.draftKey || null
      const draft = readStockAdjustDraft(draftKey)
      if (!draft) {
        markRestoreHandled('stock_adjust')
        if (draftKey) clearWorkDraft(draftKey)
        notify(tr('saved_draft_gone', 'Saved draft is gone.', 'សេចក្ដីព្រាងនេះលែងមានហើយ។'), 'error')
        return
      }
      if (stockSessionHasItems()) {
        reparkDeniedRestore(entry)
        setStockSession({ mode: 'add' })
        return
      }
      if (restoringStockAdjustRef.current?.key === entry.key) return
      restoringStockAdjustRef.current = entry
      setStockSession({ mode: draft.initialType, legacyDraft: { kind: 'stock_adjust', data: draft } })
    }
    restore(peekPendingRestore('stock_adjust'))
    const onRestore = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail?.kind !== 'stock_adjust') return
      restore(detail.entry as MinimizedWorkEntry | undefined)
    }
    window.addEventListener(RESTORE_WORK_EVENT, onRestore)
    return () => window.removeEventListener(RESTORE_WORK_EVENT, onRestore)
  }, [can, canAdjustInventoryStock, notify])
  const commitStockAdjustRestore = useCallback(() => {
    const entry = restoringStockAdjustRef.current
    if (!entry) return
    restoringStockAdjustRef.current = null
    if (!canAdjustInventoryStock || !canRestoreMinimizedWork(entry, can)) {
      setStockSession(null)
      reparkDeniedRestore(entry)
      notify(tr('permission_denied', 'You no longer have permission for this action.', 'អ្នកលែងមានសិទ្ធិសម្រាប់សកម្មភាពនេះទៀតហើយ។'), 'error')
      return
    }
    markRestoreHandled('stock_adjust')
  }, [can, canAdjustInventoryStock, notify])
  // `toModalProduct(selected)` used to be called inline in the ProductForm
  // JSX below -- a plain function returning a new object literal on every
  // render of Products.tsx, not just when `selected` itself changes. That
  // gave ProductForm's `product` prop a new identity on every background
  // re-render (notification polling, etc.) even while the edit form was
  // open and untouched, which cascaded into ProductForm's initialForm
  // useMemo -> its tab-reset effect -> silently snapping the active tab
  // back to Basic Info every few seconds. Memoizing here keyed on
  // `selected` (which only changes on real user actions -- see the
  // setSelected call sites above, none of them resync against a
  // background-refreshed products list) fixes that at the source.
  const modalProduct = useMemo(() => toModalProduct(selected), [selected])
  const [manageBatchesProduct, setManageBatchesProduct] = useState<ProductRecord | null>(null)
  const [loading,      setLoading]      = useState(true)
  const [refreshingProducts, setRefreshingProducts] = useState(false)
  const [loadError,    setLoadError]    = useState<string | null>(null)
  const [bulkActionBusy, setBulkActionBusy] = useState(false)
  const [mergeDuplicatesBusy, setMergeDuplicatesBusy] = useState(false)
  const [mergeDuplicatesReviewOpen, setMergeDuplicatesReviewOpen] = useState(false)
  const [mergeDuplicatesScope, setMergeDuplicatesScope] = useState<'leading_zero' | null>(null)
  const [mergeDuplicatesRecovery, setMergeDuplicatesRecovery] = useState<MergeDuplicatesRecoveryNotice | null>(null)
  const mergeDuplicatesAbortRef = useRef<AbortController | null>(null)
  const mergeCostReviewRef = useRef<MergeCostReview | null>(null)
  const leadingZeroManifestRef = useRef<ValidatedLeadingZeroMergeManifest | null>(null)
  const leadingZeroConfirmedGroupsRef = useRef<Map<number, string> | null>(null)
  const leadingZeroWriteInFlightRef = useRef(false)
  const leadingZeroRequestGenerationRef = useRef(0)
  const leadingZeroPreviewGenerationRef = useRef(0)
  const leadingZeroActorAuthority = captureActorReadScope('products:leading-zero-merge').authority
  useEffect(() => {
    leadingZeroRequestGenerationRef.current += 1
    leadingZeroPreviewGenerationRef.current += 1
    mergeDuplicatesAbortRef.current?.abort()
    mergeDuplicatesAbortRef.current = null
    leadingZeroWriteInFlightRef.current = false
    setMergeDuplicatesBusy(false)
    setMergeDuplicatesReviewOpen(false)
    setMergeDuplicatesScope(null)
    setMergeDuplicatesRecovery(null)
  }, [leadingZeroActorAuthority])
  // Exact-duplicate (same real barcode + same name) flagging for the list
  // rows -- user spec item #3. Single source of truth is the server sweep
  // the Duplicates review tab already uses (see utils/exactDuplicateProducts).
  // dupResolverBusyKey holds the exact-duplicate group key currently merging/
  // dismissing so its row's buttons show a spinner without freezing the rest.
  const [duplicateClusters, setDuplicateClusters] = useState<unknown[]>([])
  const [dupResolverBusyKey, setDupResolverBusyKey] = useState<string | null>(null)
  // The ONE keep-this / merge-that flow, shared with the Conflicts review: a
  // discarded twin that still holds stock asks what happens to it first.
  const { mergeWithChoice, mergeStockChoiceDialog } = useMergeStockChoice(t)
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  const { askStockKindNote, stockKindNoteDialog } = useStockKindNoteDialog(tr)
  // The label the bulk-edit form itself shows for a field, so a bulk review
  // (FX-ui) names each change the way the operator just entered it. Every
  // field buildProductBulkInfoUpdates / buildProductBulkPricingUpdates and the
  // two price adjusters can write is named here, so a Khmer screen never falls
  // back to an English column name.
  const bulkFieldLabel = useCallback((field: string): string => {
    switch (field.replace(/^cost_price_/, 'purchase_price_')) {
      case 'selling_price_usd': return tr('selling_price_usd', 'Selling price (USD)')
      case 'selling_price_khr': return tr('selling_price_khr', 'Selling price (KHR)')
      case 'wholesale_price_usd': return tr('wholesale_price_usd_full', 'Wholesale price (USD)', 'តម្លៃបោះដុំ (USD)')
      case 'wholesale_price_khr': return tr('wholesale_price_khr_full', 'Wholesale price (KHR)', 'តម្លៃបោះដុំ (KHR)')
      case 'purchase_price_usd': return tr('purchase_price_usd', 'Cost price (USD)')
      case 'purchase_price_khr': return tr('purchase_price_khr', 'Cost price (KHR)')
      case 'category': return tr('category', 'Category')
      case 'unit': return tr('unit', 'Unit')
      case 'supplier': return tr('supplier', 'Supplier')
      case 'brand': return tr('brand', 'Brand')
      case 'low_stock_threshold': return tr('low_stock_threshold', 'Low Stock Alert At')
      case 'image_gallery': case 'image_path': return tr('images', 'Images', 'រូបភាព')
      default: return tr(field, field.replace(/_/g, ' '))
    }
  }, [tr])
  const [zeroQuantityCleanupOpen, setZeroQuantityCleanupOpen] = useState(false)
  const [zeroQuantityCleanupBusy, setZeroQuantityCleanupBusy] = useState(false)
  const [wireImagesOpen, setWireImagesOpen] = useState(false)
  const [wireImagesBusy, setWireImagesBusy] = useState(false)
  // Pending delete confirmation (single or bulk) -- see DeleteConfirmModal
  // and handleDelete/handleBulkDelete below. `ids` holds whichever row(s)
  // are pending so the confirm button knows which delete to actually run;
  // the impact summary itself is computed lazily from these on open.
  const [pendingDelete, setPendingDelete] = useState<{ ids: EntityId[] } | null>(null)
  const [deleteConfirmBusy, setDeleteConfirmBusy] = useState(false)
  const [variantModal, setVariantModal] = useState<ProductRecord | null>(null)
  // Which group's title three-dot menu (add child row / add image) is
  // currently open, keyed by group.key -- see renderGroupActions below.
  // Aug 19 2026 ask.
  const [collapsedProductSections, setCollapsedProductSections] = useState<Set<string>>(() => new Set())
  const [collapsedProductGroups, setCollapsedProductGroups] = useState<Set<string>>(() => new Set())
  const [isProductFilterMenuOpen, setIsProductFilterMenuOpen] = useState(false)
  const [historyReady, setHistoryReady] = useState(false)
  const [filterMetaReady, setFilterMetaReady] = useState(false)
  const [auxOptionsReady, setAuxOptionsReady] = useState(false)
  const loadedOnceRef = useRef(false)
  const auxOptionsLoadedRef = useRef(false)
  const filterMetaLoadedRef = useRef(false)
  const filterMetaScopeRef = useRef('')
  const loadRequestRef = useRef(0)
  const auxOptionsRequestRef = useRef(0)
  const filterMetaRequestRef = useRef(0)
  const loadWatchdogRef = useRef<number | null>(null)
  const loadPromiseRef = useRef<Promise<void> | null>(null)
  const pendingLoadRef = useRef<{ silent: boolean } | null>(null)
  const latestLoadRef = useRef<((silent?: boolean) => Promise<void>) | null>(null)
  const productSaveInFlightRef = useRef(false)
  const productCreateRequestRef = useRef('')
  useEffect(() => { if (modal !== 'form') productCreateRequestRef.current = '' }, [modal])
  const [, setCatalogPricePending] = useState(listCatalogPriceAttempts)
  const catalogPricePending = listCatalogPriceAttempts()
  const catalogPriceInFlightRef = useRef(false)
  // Preserve the initiating form authority across uploads, lazy imports and
  // refreshes. The revision detects change-away-and-back, without coupling a
  // legitimate save to ordinary product-cache invalidation.
  const productSaveAuthority = JSON.stringify([user, isActive,
    can('products', 'edit'), can('products', 'add'), can('products', 'image'), canEditCosts])
  const productSaveAuthorityRef = useRef({ key: productSaveAuthority, revision: 0 })
  if (productSaveAuthorityRef.current.key !== productSaveAuthority) {
    productSaveAuthorityRef.current = { key: productSaveAuthority, revision: productSaveAuthorityRef.current.revision + 1 }
  }
  useEffect(() => () => { productSaveAuthorityRef.current.revision++ }, [])
  // Closing the successfully saved form must not invalidate its pending undo
  // snapshot. Form identity fences the write; account/permissions fence both.
  const productSaveFormRef = useRef({ id: selected?.id ?? null, revision: 0 })
  if (productSaveFormRef.current.id !== (selected?.id ?? null)) {
    productSaveFormRef.current = { id: selected?.id ?? null, revision: productSaveFormRef.current.revision + 1 }
  }
  // A product a person just saved via the edit modal stays visible in the
  // current results even if a background/automatic refresh (a sync
  // broadcast from another tab, or the post-save reload the save flow
  // itself triggers) would otherwise re-fetch the page and find it no
  // longer matches the active filters -- e.g. its category changed to one
  // that isn't currently selected. Cleared only when the person actually
  // changes the search box themselves (see handleSearchInputChange below),
  // matching "stays until I search again" rather than "stays forever" or
  // "disappears on the very next silent refresh."
  const pinnedEditedProductsRef = useRef<Map<number, ProductRecord>>(new Map())
  const pendingClearRef = useRef<Map<string, { id: string; words: StockKindNoteValue }>>(new Map())
  const pendingMovesRef = useRef<Map<string, string>>(new Map())
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  // The code of a scan whose exact match has not been revealed yet; typing clears it.
  const pendingScanRef = useRef<string | null>(null)
  const [scanRevealCount, setScanRevealCount] = useState(0)
  const productDeleteInFlightRef = useRef(false)
  const bulkActionInFlightRef = useRef(false)
  const initializedCollapsedGroupKeysRef = useRef<Set<string>>(new Set())
  // One long-press timer/start-point slot per visible row, keyed by
  // product id -- see utils/longPress.ts for why this can't just be a
  // useRef *inside* renderDesktopProductRow/renderMobileProductCard
  // (they're called once per row from a .map(), not mounted as their
  // own components). Never explicitly pruned: it only ever holds a
  // handful of small plain objects for currently-rendered rows, and a
  // stale entry for a row that's scrolled out of view is inert (no
  // pending timer) until that row's id is pressed again, at which point
  // it's just reused.
  const longPressStateByRowIdRef = useRef<Map<number, LongPressState>>(new Map())
  const getLongPressState = useCallback((rowId: number): LongPressState => {
    const existing = longPressStateByRowIdRef.current.get(rowId)
    if (existing) return existing
    const created = createLongPressState()
    longPressStateByRowIdRef.current.set(rowId, created)
    return created
  }, [])
  const actionHistory = useActionHistory({ limit: 10, notify, scope: 'products', enabled: historyReady, user })
  const debouncedSearch = useDebouncedValue(search, productSearchDelay(search, 180))
  // "Searchable filter for special stock states" (progress.md backlog item
  // #2): a term like `stock:0` or `out of stock` inside the search box is
  // parsed out here and treated as if "Out of stock" had been picked from
  // the Filter menu -- stockFilterOverride only kicks in when the person
  // hasn't already picked a real stockFilter value themselves (dropdown
  // wins if both are set, rather than silently fighting each other).
  // cleanedSearchQuery has the token stripped so it's never sent to the
  // server as literal search text or re-matched against product names by
  // the client-side re-filter below.
  const parsedSearch = useMemo(() => parseProductSearchStockToken(debouncedSearch), [debouncedSearch])
  const cleanedSearchQuery = parsedSearch.cleanedQuery
  const searchIndexGeneration = useProductSearchIndex(isActive)
  const searchTooShort = isProductSearchTooShort(cleanedSearchQuery)
  const lastSearchParamsKeyRef = useRef('{}')
  // The metrics label of the text search; kept out of the key so the index finishing its load sends nothing again.
  const searchLabelRef = useRef<Record<string, string>>({})
  const productSearchParamsKey = useMemo(
    () => {
      if (isProductSearchTooShort(cleanedSearchQuery)) return lastSearchParamsKeyRef.current
      const request = productSearchRequest(cleanedSearchQuery, { mode: searchMode })
      searchLabelRef.current = request.label
      const key = JSON.stringify(request.params)
      lastSearchParamsKeyRef.current = key
      return key
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cleanedSearchQuery, searchMode, searchIndexGeneration],
  )
  const effectiveStockState = stockFilter !== 'all' ? stockFilter : (parsedSearch.hasZeroStockToken ? 'out' : 'all')
  // Every product create, edit, bulk edit, restore and removal goes through one of
  // these two wrappers. A Review Required save answers 202 { pending: true } and
  // applies nothing; noteQueuedForReview then refreshes the "waiting for review"
  // tags at once, so the request the person just made shows on its row (or on the
  // Add button, for a create) without waiting for the next page visit.
  const runProductWriteMutation = useCallback(<T,>(loader: Loader<T>, label: string, timeoutMs = PRODUCT_WRITE_MUTATION_TIMEOUT_MS): Promise<T> => (
    withLoaderTimeout(loader, label, timeoutMs).then(noteQueuedForReview)
  ), [])
  const runProductDeleteMutation = useCallback(<T,>(loader: Loader<T>, label: string): Promise<T> => (
    withLoaderTimeout(loader, label, PRODUCT_DELETE_MUTATION_TIMEOUT_MS).then(noteQueuedForReview)
  ), [])
  const runProductStockMutation = useCallback(<T,>(loader: Loader<T>, label: string): Promise<T> => (
    withLoaderTimeout(loader, label, PRODUCT_STOCK_MUTATION_TIMEOUT_MS)
  ), [])

  const load = useCallback(async (silent = false) => {
    pendingClearRef.current.clear()
    pendingMovesRef.current.clear()
    if (loadPromiseRef.current) {
      const currentPending = pendingLoadRef.current || { silent: true }
      currentPending.silent = currentPending.silent && silent
      pendingLoadRef.current = currentPending
      return loadPromiseRef.current
    }
    const requestId = beginTrackedRequest(loadRequestRef)
    const promise = (async () => {
      if (loadWatchdogRef.current !== null) window.clearTimeout(loadWatchdogRef.current)
      const firstLoad = !loadedOnceRef.current
      if (!silent || firstLoad) {
        setLoadError(null)
        if (firstLoad) setLoading(true)
        else setRefreshingProducts(true)
        loadWatchdogRef.current = window.setTimeout(() => {
          if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
          setRefreshingProducts(false)
          setLoadError(tr('products_load_slow', 'Products are taking longer than expected. Tap Retry or revisit the page in a moment.'))
        }, 10000)
      } else {
        setRefreshingProducts(true)
      }
      try {
        const productQuery = {
          page: productPage,
          pageSize: productPageSize,
          ...(JSON.parse(productSearchParamsKey) as Record<string, string>),
          ...searchLabelRef.current,
          searchMode,
          // No searchFields override here (was hard-coded to 'name', which
          // forced the server into a name-only LIKE clause and silently
          // dropped barcode/sku/brand/category/supplier/description/unit
          // matches -- see buildSearchFilters in cloudflare/src/routes/
          // products.ts). Omitting it lets the server do the same
          // multi-field match POS.tsx's query already gets by never
          // setting this param either.
          category: catFilter.size ? [...catFilter].join(',') : '',
          brand: brandFilter.size ? [...brandFilter].join(',') : '',
          supplier: supplierFilter.size ? [...supplierFilter].join(',') : '',
          // Exact-match unit filter -- see unitFilter's own declaration
          // comment for why this exists (the ManageUnitsModal "which
          // products use this unit" review flow no longer piggybacks on
          // free-text search).
          unit: unitFilter || '',
          branchId: branchFilter === 'all' ? '' : branchFilter,
          // Was forcing 'positive' (in-stock + low-stock, excluding
          // out-of-stock) here whenever a branch was selected and the
          // person hadn't actively picked a stock-status filter -- i.e.
          // "no filter" silently became "in-stock/low-stock only" the
          // moment a branch was chosen, even though 'all' is supposed to
          // mean everything. No such override exists for the pageSize/
          // sort/etc params, and Inventory.tsx's equivalent query passes
          // stockFilter straight through -- there's no reason branch
          // selection alone should change what "all" means here.
          stockState: effectiveStockState === 'all' ? '' : effectiveStockState,
          groupState: groupFilter === 'all' ? '' : groupFilter,
          initial: initialFilter === 'all' ? '' : initialFilter,
          // "Issues" quick filter -- see buildIssueStateClauses in
          // cloudflare/src/lib/searchMatch.ts. Multi-value, OR'd.
          issueState: issueFilter === 'all' ? '' : issueFilter,
          // G1 promo filter -- server-side, so it holds across pagination.
          promo: promoFilter === 'all' ? '' : promoFilter,
          // 9.2 auto-merged facet -- same server-side contract as promo.
          merged: mergedFilter === 'all' ? '' : mergedFilter,
          sort: productSortDirection === 'asc' ? 'created_asc'
            : productSortDirection === 'name_asc' ? 'name_asc'
            : productSortDirection === 'name_desc' ? 'name_desc'
            : 'created_desc',
          // tagged_lots folds the held-stock groups for this page into the answer (no second request).
          include: 'branch_stock,images,batches,tagged_lots',
        }
        const result = await settleLoaderMap({
          products: () => productApi.searchProducts(productQuery),
        })
        const rawProductPayload = result.values.products
        const productPayload = Array.isArray(rawProductPayload)
          ? rawProductPayload
          : (isObjectRecord(rawProductPayload) ? rawProductPayload as ProductSearchResponse : {})
        const productPayloadObject = Array.isArray(productPayload) ? null : productPayload
        const prods = Array.isArray(productPayloadObject?.items)
          ? productPayloadObject.items
          : (Array.isArray(productPayload) ? productPayload : [])
        const searchFilters = productPayloadObject?.filters || {}
        const payloadPromotionRules = (productPayloadObject as Record<string, unknown> | null)?.promotion_rules
        if (Array.isArray(payloadPromotionRules)) setPromotionRules(payloadPromotionRules as PromotionRule[])
        const searchProvidedFilterMeta = isObjectRecord(productPayloadObject?.filters)
          || Array.isArray(productPayloadObject?.initials)

        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
        const versionMismatchError = Object.values(result.errors || {}).find(isApiVersionMismatchError)
        if (versionMismatchError) {
          setLoadError(getErrorMessage(versionMismatchError, 'Product API version mismatch'))
          throw versionMismatchError
        }
        setProductsRanked(Boolean((productQuery as Record<string, unknown>).rankIds))
        setAnsweredSearchKey(productSearchParamsKey)
        // Set in the same batch as the rows so a page never renders without its held stock. Absent when the
        // account lacks Inventory view: the tagged effect then falls back to the separate read and its refusal.
        setFoldedTagged(Array.isArray(productPayloadObject?.tagged_lots)
          ? { ids: new Set(prods.map((p) => String(p.id))), items: productPayloadObject.tagged_lots }
          : null)
        if (Array.isArray(prods)) {
          // Re-insert any pinned just-edited products the fresh server
          // page no longer contains (see pinnedEditedProductsRef's own
          // comment) -- keeps the row on screen with its saved data
          // instead of it silently vanishing from an in-progress review
          // pass before the person has searched again.
          if (pinnedEditedProductsRef.current.size) {
            const presentIds = new Set(prods.map((p) => Number(p.id)))
            const missingPinned = Array.from(pinnedEditedProductsRef.current.entries())
              .filter(([id]) => !presentIds.has(id))
              .map(([, snapshot]) => snapshot)
            setProducts(missingPinned.length ? [...prods, ...missingPinned] : prods)
          } else {
            setProducts(prods)
          }
        }
        setProductTotal(Number(productPayloadObject?.total ?? prods.length) || 0)
        // The server clamps pageSize server-side (see routes/products.ts's
        // clampInt(query.pageSize, 20, 1, 100)) and echoes back whatever it
        // actually used. Without reading that back, a custom page size
        // above the server's cap stayed shown in the selector forever even
        // though far fewer items were actually being returned per page --
        // productTotalPages was computed from the stale, too-large number,
        // so paging past the first couple of pages landed on results that
        // didn't match what the footer claimed. Inventory.tsx already does
        // this resync for its equivalent request.
        if (productPayloadObject?.pageSize != null) {
          const echoedPageSize = Number(productPayloadObject.pageSize)
          if (Number.isFinite(echoedPageSize) && echoedPageSize > 0 && echoedPageSize !== Number(productPageSize)) {
            setProductPageSize(echoedPageSize)
          }
        }
        setProductFilterMeta((previous) => {
          const hasPreviousMeta = Array.isArray(previous?.brands) && previous.brands.length
            || Array.isArray(previous?.categories) && previous.categories.length
            || Array.isArray(previous?.suppliers) && previous.suppliers.length
            || Array.isArray(previous?.initials) && previous.initials.length
          if (hasPreviousMeta) return previous
          return {
            brands: Array.isArray(searchFilters?.brands) ? searchFilters.brands : [],
            categories: Array.isArray(searchFilters?.categories) ? searchFilters.categories : [],
            suppliers: Array.isArray(searchFilters?.suppliers) ? searchFilters.suppliers : [],
            initials: aggregateProductInitials(searchFilters?.initials || productPayloadObject?.initials || []),
          }
        })
        if (searchProvidedFilterMeta) {
          filterMetaLoadedRef.current = true
          setFilterMetaReady(false)
          invalidateTrackedRequest(filterMetaRequestRef)
        }

        if (!result.hasAnySuccess) {
          throw new Error(getFirstLoaderError(result.errors, tr('products_load_failed', 'Products not loaded')))
        }
        loadedOnceRef.current = true
        setLoadError(null)

        if (result.hasErrors && !silent) {
          notify(t('products_partial_load') || 'Some product data is still catching up. The page will keep refreshing as data arrives.', 'warning')
        }
      } catch (e) {
        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
        const nextMessage = getErrorMessage(e, tr('products_load_failed', 'Products not loaded'))
        if (!loadedOnceRef.current) {
          setLoadError(nextMessage)
          notify(nextMessage, 'error')
        } else if (!silent) {
          notify(tr('products_refresh_failed', 'Not refreshed. Showing last loaded.'), 'warning')
        }
      } finally {
        if (loadWatchdogRef.current !== null) window.clearTimeout(loadWatchdogRef.current)
        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
        setLoading(false)
        setRefreshingProducts(false)
      }
    })()
    const wrappedPromise = promise.finally(() => {
      if (loadPromiseRef.current === wrappedPromise) {
        loadPromiseRef.current = null
      }
      const pending = pendingLoadRef.current
      if (pending) {
        pendingLoadRef.current = null
        queueMicrotask(() => {
          const nextLoad = latestLoadRef.current || load
          nextLoad(Boolean(pending.silent)).catch(() => {})
        })
      }
    })
    loadPromiseRef.current = wrappedPromise
    return wrappedPromise
  }, [branchFilter, brandFilter, catFilter, productSearchParamsKey, effectiveStockState, groupFilter, initialFilter, issueFilter, mergedFilter, notify, productPage, productPageSize, productSortDirection, promoFilter, searchMode, supplierFilter, t, tr, unitFilter])

  useEffect(() => {
    latestLoadRef.current = load
  }, [load])

  const fetchProductsByIds = useCallback(async (ids: EntityId[] = []): Promise<ProductRecord[]> => {
    const uniqueIds = Array.from(new Set(
      (ids || [])
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0),
    ))
    if (!uniqueIds.length) return []
    const payload = await withLoaderTimeout(
      () => productApi.getProductsByIds(uniqueIds, { include: 'branch_stock,images,batches' }),
      'Products by id',
      PRODUCTS_BY_ID_TIMEOUT_MS * Math.ceil(uniqueIds.length / 100),
    )
    // Resolve by id, never by position. Consumers here take latestProducts[0]
    // for a single-id refetch (post-save snapshot, undo/redo, created-row
    // confirm); a response that is not exactly the requested row must yield
    // nothing rather than bind those flows to a stranger. /api/products/search
    // ignored `ids` outright until this lane fixed it, and answered with the
    // catalog's first row by name instead.
    const wanted = new Set(uniqueIds)
    return Array.isArray(payload)
      ? payload.filter((row) => wanted.has(Number((row as { id?: unknown })?.id)))
      : []
  }, [])

  // P4-4b fix 6: a single stock adjust used to call load(true) -- a full
  // re-search of the current filtered/sorted/paginated page (every visible
  // row, with branch_stock/images/batches joins) -- to reflect a change to
  // ONE row. patchProductRow replaces that row in place; the page's own
  // totals/badges (low-stock counts, stock-value sums, etc.) all derive from
  // the `products` array itself via memoized selectors, so they recompute
  // correctly from the same array with just the one row's data updated,
  // without a network round trip for the other rows on the page.
  const patchProductRow = useCallback((updated: ProductRecord | undefined | null): boolean => {
    const id = Number(updated?.id || 0)
    if (!id) return false
    const exists = products.some((product) => Number(product?.id || 0) === id)
    if (!exists) return false
    setProducts((prev) => prev.map((product) => (
      Number(product?.id || 0) === id ? { ...product, ...updated } : product
    )))
    return true
  }, [products])

  // The Stock Session reports completion as onDone: () => void, with no
  // response to patch from. When it saved exactly one product (the detail's
  // Adjust), this refetches just that row, and falls back to a full load(true)
  // when the id is unknown or the row no longer matches the page.
  const refreshAdjustedProduct = useCallback(async (productId: EntityId | null | undefined): Promise<void> => {
    const id = Number(productId || 0)
    if (!id) {
      await load(true)
      return
    }
    try {
      const [latest] = await fetchProductsByIds([id])
      if (!latest || !patchProductRow(latest)) await load(true)
    } catch {
      await load(true)
    }
  }, [fetchProductsByIds, load, patchProductRow])

  useEffect(() => {
    let disposed = false
    const restoreEdit = async (entry: MinimizedWorkEntry | null | undefined) => {
      if (!entry || entry.kind !== 'edit_product') return
      const restoreScope = captureMinimizedWorkRestoreScope(entry)
      const restoreRevision = ++productWorkIntentRef.current.revision
      const authorityRevision = productSaveAuthorityRef.current.revision
      if (productWorkIntentRef.current.modal || productWorkIntentRef.current.stockSession) {
        reparkDeniedRestore(entry, restoreScope)
        return
      }
      const productId = Number(entry.payload?.productId || 0)
      if (!productId || !can('products', 'edit') || !canRestoreMinimizedWork(entry, can)) {
        reparkDeniedRestore(entry, restoreScope)
        notify(tr('permission_denied', 'You no longer have permission for this action.', 'អ្នកលែងមានសិទ្ធិសម្រាប់សកម្មភាពនេះទៀតហើយ។'), 'error')
        return
      }
      try {
        const current = (await fetchProductsByIds([productId]))[0]
        if (disposed || productWorkIntentRef.current.revision !== restoreRevision || productSaveAuthorityRef.current.revision !== authorityRevision) {
          reparkDeniedRestore(entry, restoreScope)
          return
        }
        if (!current) throw new Error('Product is no longer available')
        setSelected(current)
        setFormInitialTab('basic')
        setModal('form')
        markRestoreHandled('edit_product')
      } catch (error) {
        reparkDeniedRestore(entry, restoreScope)
        if (!disposed && productWorkIntentRef.current.revision === restoreRevision && productSaveAuthorityRef.current.revision === authorityRevision) notify(error instanceof Error ? error.message : String(error), 'error')
      }
    }

    const pending = consumePendingRestore('edit_product')
    if (pending) void restoreEdit(pending)
    const onRestore = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail?.kind !== 'edit_product') return
      void restoreEdit(detail.entry as MinimizedWorkEntry | undefined)
    }
    window.addEventListener(RESTORE_WORK_EVENT, onRestore)
    return () => {
      disposed = true
      window.removeEventListener(RESTORE_WORK_EVENT, onRestore)
    }
  }, [can, fetchProductsByIds, notify, tr])

  const loadAuxOptions = useCallback(async (label = 'Product auxiliary options') => {
    if (auxOptionsLoadedRef.current) return
    const requestId = beginTrackedRequest(auxOptionsRequestRef)
    const auxResult = await settleLoaderMap({
      categories: () => withLoaderTimeout(() => productApi.getCategories(), 'Product categories', PRODUCTS_AUX_OPTIONS_TIMEOUT_MS),
      units: () => withLoaderTimeout(() => productApi.getUnits(), 'Product units', PRODUCTS_AUX_OPTIONS_TIMEOUT_MS),
      branches: () => withLoaderTimeout(() => productApi.getBranches(), 'Product branches', PRODUCTS_AUX_OPTIONS_TIMEOUT_MS),
    })
    if (!isTrackedRequestCurrent(auxOptionsRequestRef, requestId)) return
    const cats = auxResult.values.categories
    const unitList = auxResult.values.units
    const brs = auxResult.values.branches
    if (Array.isArray(cats)) setCategories(cats)
    if (Array.isArray(unitList)) setUnits(unitList)
    if (Array.isArray(brs)) setBranches((brs || []).filter((branch) => branch.is_active))
    if (Array.isArray(cats) || Array.isArray(unitList) || Array.isArray(brs)) {
      auxOptionsLoadedRef.current = true
    }
    if (auxResult.hasErrors) {
      console.warn(`[Products] ${label} partially failed:`, getFirstLoaderError(auxResult.errors, 'option load failed'))
    }
  }, [])

  useEffect(() => {
    if (!isActive) {
      setHistoryReady(false)
      setFilterMetaReady(false)
      setAuxOptionsReady(false)
      if (loadWatchdogRef.current !== null) window.clearTimeout(loadWatchdogRef.current)
      invalidateTrackedRequest(loadRequestRef)
      invalidateTrackedRequest(auxOptionsRequestRef)
      invalidateTrackedRequest(filterMetaRequestRef)
      loadPromiseRef.current = null
      pendingLoadRef.current = null
      setLoading(false)
      return
    }
    const silent = loadedOnceRef.current
    load(silent)
  }, [isActive, load])
  useEffect(() => {
    if (!isActive) {
      setAuxOptionsReady(false)
      return undefined
    }
    if (!loadedOnceRef.current || loading || auxOptionsLoadedRef.current) return undefined
    setAuxOptionsReady(true)
    return undefined
  }, [isActive, loading])
  useEffect(() => {
    if (!isActive || auxOptionsLoadedRef.current) return
    const optionUiOpen = isProductFilterMenuOpen
      || Boolean(bulkEditMode)
      || modal === 'form'
      || modal === 'bulk'
      || modal === 'cats'
      || modal === 'units'
    if (optionUiOpen) setAuxOptionsReady(true)
  }, [bulkEditMode, isActive, isProductFilterMenuOpen, modal])
  useEffect(() => {
    if (!isActive || !auxOptionsReady || auxOptionsLoadedRef.current) return
    void loadAuxOptions('Product auxiliary options').catch(() => {})
  }, [auxOptionsReady, isActive, loadAuxOptions])
  useEffect(() => {
    if (!isActive) {
      setHistoryReady(false)
      return undefined
    }
    if (!loadedOnceRef.current || loading) return undefined
    setHistoryReady(true)
    return undefined
  }, [isActive, loading])
  const filterMetaScope = useMemo(() => JSON.stringify([
    branchFilter === 'all' ? '' : branchFilter,
    brandFilter.size ? [...brandFilter].sort().join(',') : '',
    catFilter.size ? [...catFilter].sort().join(',') : '',
    supplierFilter.size ? [...supplierFilter].sort().join(',') : '',
    stockFilter === 'all' ? '' : stockFilter,
    groupFilter === 'all' ? '' : groupFilter,
  ]), [branchFilter, brandFilter, catFilter, groupFilter, stockFilter, supplierFilter])
  useEffect(() => {
    if (filterMetaScopeRef.current === filterMetaScope) return
    filterMetaLoadedRef.current = false
    setFilterMetaReady(false)
    invalidateTrackedRequest(filterMetaRequestRef)
  }, [filterMetaScope])
  useEffect(() => {
    if (!isActive) {
      setFilterMetaReady(false)
      return undefined
    }
    if (!loadedOnceRef.current || loading || filterMetaLoadedRef.current) return undefined
    setFilterMetaReady(true)
    return undefined
  }, [isActive, loading])
  useEffect(() => {
    if (!isActive || !filterMetaReady || filterMetaLoadedRef.current) return
    filterMetaLoadedRef.current = true
    const requestId = beginTrackedRequest(filterMetaRequestRef)
    const filterMetaQuery = {
      branchId: branchFilter === 'all' ? '' : branchFilter,
      brand: brandFilter.size ? [...brandFilter].join(',') : '',
      category: catFilter.size ? [...catFilter].join(',') : '',
      supplier: supplierFilter.size ? [...supplierFilter].join(',') : '',
      stockState: stockFilter === 'all' ? '' : stockFilter,
      groupState: groupFilter === 'all' ? '' : groupFilter,
    }
    void withLoaderTimeout(() => productApi.getProductFilters(filterMetaQuery), 'Product filters', PRODUCTS_FILTER_META_TIMEOUT_MS).then((filters) => {
      filterMetaScopeRef.current = filterMetaScope
      if (!isTrackedRequestCurrent(filterMetaRequestRef, requestId)) return
      setProductFilterMeta({
        brands: Array.isArray(filters?.brands) ? filters.brands : [],
        categories: Array.isArray(filters?.categories) ? filters.categories : [],
        suppliers: Array.isArray(filters?.suppliers) ? filters.suppliers : [],
        initials: aggregateProductInitials(filters?.initials || []),
      })
    }).catch(() => {})
  }, [filterMetaReady, isActive])
  useEffect(() => {
    if (!isActive || !syncChannelTs) return
    if (syncChannelReason === 'cache-refresh') {
      const sourceTable = syncChannelSource.split(':')[0]
      if (['products', 'categories', 'units', 'branches', 'suppliers', 'settings'].includes(sourceTable)) return
    }
    if (['products', 'categories', 'units', 'branches', 'suppliers', 'settings'].includes(syncChannelName)) {
      filterMetaLoadedRef.current = false
      setFilterMetaReady(false)
      invalidateTrackedRequest(filterMetaRequestRef)
      if (['categories', 'units', 'branches', 'settings'].includes(syncChannelName)) {
        auxOptionsLoadedRef.current = false
        setAuxOptionsReady(false)
        invalidateTrackedRequest(auxOptionsRequestRef)
      }
      load(true)
    } else if (['inventory', 'sales', 'returns'].includes(syncChannelName)) {
      // Stock-affecting events from other pages (POS sales, inventory
      // adjustments/transfers, customer/supplier returns) don't change the
      // filter meta (categories/units/branches/suppliers), only per-product
      // stock_quantity/branch_stock -- so just re-fetch the current page
      // silently, skipping the filter-meta invalidation above.
      load(true)
    }
  }, [isActive, load, syncChannelName, syncChannelReason, syncChannelSource, syncChannelTs])
  useEffect(() => () => {
    if (loadWatchdogRef.current !== null) window.clearTimeout(loadWatchdogRef.current)
    invalidateTrackedRequest(loadRequestRef)
    invalidateTrackedRequest(auxOptionsRequestRef)
    invalidateTrackedRequest(filterMetaRequestRef)
    loadPromiseRef.current = null
    pendingLoadRef.current = null
  }, [])

  // P4-4b item 5: images used to upload one-at-a-time (a `for...of` + `await`
  // loop), so a 5-image gallery paid for 5 sequential round trips even though
  // each upload is independent. A small worker pool now runs up to
  // GALLERY_UPLOAD_CONCURRENCY uploads at once while writing each result into
  // its ORIGINAL index of a pre-sized array, so final gallery order is still
  // exactly the order the person picked/cropped the images in, regardless of
  // which upload happens to finish first. Error behaviour is unchanged: any
  // failed upload still fails the whole save (uploadGalleryImages still
  // throws), it just now reports the first failure encountered rather than
  // necessarily the first entry in gallery order, since later entries may
  // already be in flight by the time an earlier one fails.
  const GALLERY_UPLOAD_CONCURRENCY = 3

  const uploadGalleryImages = async (productId: EntityId | null | undefined, gallery: unknown[] = [], assertCurrent?: () => void): Promise<string[]> => {
    const entries = normalizeProductGallery(gallery)
    const results: string[] = new Array(entries.length)
    let firstError: Error | null = null
    let cursor = 0
    const runWorker = async () => {
      while (cursor < entries.length) {
        assertCurrent?.()
        const index = cursor
        cursor += 1
        const entry = entries[index]
        if (!entry.startsWith('data:image/')) {
          results[index] = entry
          continue
        }
        const ext = entry.startsWith('data:image/png')
          ? '.png'
          : entry.startsWith('data:image/webp')
            ? '.webp'
            : entry.startsWith('data:image/gif')
              ? '.gif'
              : '.jpg'
        const fileName = `product_${productId || 'new'}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`
        try {
          const uploaded = await runProductWriteMutation(
            () => productApi.uploadProductImage({ productId, filePath: entry, fileName }, assertCurrent),
            'Upload product image',
            PRODUCT_IMAGE_UPLOAD_TIMEOUT_MS,
          )
          assertCurrent?.()
          if (!uploaded?.path) throw new Error(uploaded?.error || 'Image upload failed')
          results[index] = uploaded.path
        } catch (e) {
          if (!firstError) firstError = e instanceof Error ? e : new Error(String(e))
        }
      }
    }
    const workerCount = Math.max(1, Math.min(GALLERY_UPLOAD_CONCURRENCY, entries.length))
    await Promise.all(Array.from({ length: workerCount }, runWorker))
    if (firstError) throw firstError
    return normalizeProductGallery(results)
  }

  // S4-12: one product, written for the create-products session. Deliberately
  // the SAME image-upload + create path handleSaveWithGallery uses below --
  // the session modal owns the header/session model, never a second product
  // write route. Resolves the new id; throws so the item form can report the
  // failure and keep the typed product on screen to be corrected.
  const prepareProductForSession = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const form = payload as unknown as ProductRecord
    if (!String(form.name || '').trim()) throw new Error(t('name') + ' required')
    const galleryInput = normalizeProductGallery(form.image_gallery, form.image_path || null)
    const uploadedGallery = await uploadGalleryImages(null, galleryInput)
    return {
      ...form,
      image_gallery: uploadedGallery,
      image_path: uploadedGallery[0] || null,
    }
  }

  // `opened`: the row the form was opened over, or a restored draft was typed over.
  const handleSaveWithGallery = async (form: ProductRecord, opened?: ProductRecord | null) => {
    const typed = form as unknown as Record<string, unknown>
    const { keepNewerUntouched } = await loadProductWriteHelpers()
    form = keepNewerUntouched(form, opened, selected)
    // A field taken from the newest row counts as seen there, so it is neither written nor undone as this person's.
    const rebased = Object.fromEntries(Object.entries(form).filter(([field, value]) => value !== typed[field]))
    const revision = productSaveAuthorityRef.current.revision
    const formRevision = productSaveFormRef.current.revision
    const assertAuthority = captureProductWriteGuard(() => {
      if (productSaveAuthorityRef.current.revision !== revision || !isActive || !can('products', selected ? 'edit' : 'add')) {
        throw Object.assign(new Error('Product save belongs to an earlier account, permission or form. Reopen it before saving.'), { name: 'AbortError', code: 'stale_write_scope' })
      }
    })
    const assertCurrent = () => {
      assertAuthority()
      if (productSaveFormRef.current.revision !== formRevision) {
        throw Object.assign(new Error('Product form changed before saving completed.'), { name: 'AbortError', code: 'stale_write_scope' })
      }
    }
    assertCurrent()
    form = omitUnauthorizedCatalogCosts(form, user)
    if (!form.name?.trim()) throw new Error(t('name') + ' required')
    if (!beginSingleAction(productSaveInFlightRef)) throw new Error(t('saving_label') || 'Saving…')
    try {
      let seenRow: ProductRecord | null = selected ? ((opened?.id === selected.id ? opened : openedProductRef.current) ?? null) : null
      if (seenRow) seenRow = { ...seenRow, ...rebased }
      let previousSnapshot = seenRow ? cloneHistorySnapshot(seenRow) : null
      const galleryInput = normalizeProductGallery(form.image_gallery, form.image_path || null)
      const uploadedGallery = await uploadGalleryImages(selected?.id || null, galleryInput, assertCurrent)
      assertCurrent()
      // One id per Add product form until it saves: another press after a lost answer adds no second stock-in. The form
      // keeps its own id in its draft, so it wins; the ref covers a form that sends none.
      const createRequestId = !selected
        ? (productCreateRequestRef.current = String(form.client_request_id || '') || productCreateRequestRef.current || createClientRequestId('product'))
        : ''
      let payload = {
        ...form,
        image_gallery: uploadedGallery,
        image_path: uploadedGallery[0] || null,
        // The optimistic-concurrency token is the version THIS screen opened
        // (the row `selected` was set from), sent explicitly so it is the one
        // the 409 handler below refreshes. Owner report, 22 Sep: a phone whose
        // list (or restored draft) was days old had every edit of a product
        // changed since refused as "changed on another device", with no way
        // forward but a full reload.
        expectedUpdatedAt: selected?.updated_at || undefined,
        client_request_id: createRequestId || form.client_request_id || undefined,
        userId: user?.id,
        userName: user?.name,
      }
      let createdProductId = 0
      // Sep 16 2026 owner ruling / P10-5: a same-name product whose barcode
      // only differs by a leading zero (or is empty/broken) is the SAME
      // product -- POST/PUT /products now folds the create/edit straight
      // into that row and answers 200 with folded_into/merged_into (the
      // survivor's id), never a 409 dead-end. extractHistoryResultId reads
      // res.id first, which the route already sets to the survivor's id on
      // a fold, so createdProductId/targetProductId below already resolve
      // to the survivor and the refresh/pin logic already opens it -- the
      // only thing missing was telling the person their product landed on
      // an existing row instead of a new one.
      let foldedIntoName: string | null = null
      // Owner ruling 16 (13 Oct 2026): a create that folds into an existing product records the typed starting
      // quantity as a normal stock-in and answers it as `stock_in`; say how much landed, not just that it folded.
      let foldedStockInQuantity = 0
      // Owner, 13 Oct 2026 (review is queue-first): a Review Required save
      // answers 202 { pending: true } and nothing is applied until a reviewer
      // approves -- say so, and push no Undo entry for a change that has not
      // happened.
      let pendingReview = false
      let renamedRows: unknown = null
      let renamedAlone = false
      let brandKept = false
      if (!selected) {
        const res = await runProductWriteMutation(() => productApi.createProduct(payload, assertCurrent), 'Create product')
        assertCurrent()
        if (!res?.success) throw new Error(res?.error || 'Failed to create product')
        productCreateRequestRef.current = ''
        pendingReview = (res as { pending?: unknown })?.pending === true
        createdProductId = extractHistoryResultId(res)
        if ((res as { folded_into?: unknown })?.folded_into) {
          foldedIntoName = String((res as { item?: { name?: unknown } })?.item?.name || form.name || '')
          foldedStockInQuantity = Number((res as { stock_in?: { quantity?: unknown } })?.stock_in?.quantity) || 0
        }
      } else {
        const { saveResolvingClashes } = await loadProductWriteHelpers()
        const shown = (value: unknown) => Array.isArray(value) ? String(value.length) : value === null || value === undefined || value === '' ? '—' : String(value)
        const saved = await saveResolvingClashes(payload, seenRow, {
          send: (body) => runProductWriteMutation(() => productApi.updateProduct(selected.id || 0, body, assertCurrent), 'Update product'),
          latest: async () => (await fetchProductsByIds([selected.id || 0]))[0],
          // Both values by field name; the person keeps their own, or keeps the other's and saves the rest.
          choose: async (clashes, keep) => askToConfirm({
            title: keep === 'mine'
              ? tr('product_clash_title', 'Somebody else changed this product', 'មានអ្នកផ្សេងបានប្ដូរផលិតផលនេះ')
              : tr('product_clash_keep_title', 'Keep their values and save the rest?', 'រក្សាតម្លៃរបស់គេ ហើយរក្សាទុកអ្វីដែលនៅសល់?'),
            items: clashes.map((clash) => ({
              label: bulkFieldLabel(clash.field),
              value: tr('product_clash_values', 'Yours: {mine} · Theirs: {theirs}', 'របស់អ្នក៖ {mine} · របស់គេ៖ {theirs}').replace('{mine}', shown(clash.mine)).replace('{theirs}', shown(clash.theirs)),
            })),
            confirmLabel: keep === 'mine' ? tr('product_clash_mine', 'Save mine', 'រក្សាទុករបស់ខ្ញុំ') : tr('product_clash_theirs', 'Keep theirs', 'រក្សារបស់គេ'),
          }),
        })
        payload = saved.body as typeof payload
        seenRow = saved.seen
        previousSnapshot = seenRow ? cloneHistorySnapshot(seenRow) : null
        const res = saved.response
        assertCurrent()
        if (res?.success === false) throw new Error(res.error || 'Failed to update product')
        pendingReview = (res as { pending?: unknown })?.pending === true
        renamedRows = (res as { renamed_rows?: unknown }).renamed_rows
        const alone = (res as { renamed_alone?: string[] }).renamed_alone
        renamedAlone = Boolean(alone)
        brandKept = Boolean(alone?.includes('brand'))
        if ((res as { merged_into?: unknown })?.merged_into) {
          foldedIntoName = String((res as { item?: { name?: unknown } })?.item?.name || form.name || '')
        }
      }
      if (pendingReview) {
        notify(tr('reason_submitted_for_review', 'Submitted for review -- changes will appear once approved.'))
        if (renamedAlone) notify(tr('product_renamed_alone', 'Saved for this product only. The other products were not renamed.', 'បានរក្សាទុកសម្រាប់ផលិតផលនេះប៉ុណ្ណោះ។ ផលិតផលផ្សេងទៀតមិនបានប្ដូរឈ្មោះទេ។'), 'warning')
        return
      }

      // The write itself is now confirmed done -- tell the person right
      // away and let ProductForm clear its dirty latch/draft before it closes.
      // Everything below this point (re-fetching
      // the canonical row for the undo/redo snapshot, pinning it in the
      // current view, refreshing the background list) is best-effort
      // enrichment, not part of whether the save succeeded. It used to sit
      // inside this same try block, so a transient failure in any of it
      // (most concretely, fetchProductsByIds racing an unrelated search
      // and getting cancelled -- see getProductsByIds's own comment) fell
      // into this function's catch and told the person their save had
      // failed when it hadn't. Wrapped separately below so that can't
      // happen again.
      const targetProductId = selected ? Number(selected.id || 0) : createdProductId
      notify(foldedIntoName
        ? (foldedStockInQuantity > 0
          ? tr('product_folded_into_existing_stock', 'Added {qty} to existing product {name}', 'បានបន្ថែមស្តុក {qty} ទៅផលិតផលដែលមានស្រាប់ {name}')
            .replace('{qty}', String(foldedStockInQuantity)).replace('{name}', foldedIntoName)
          : tr('product_folded_into_existing', 'Added to existing product {name}', 'បានបន្ថែមទៅផលិតផលដែលមានស្រាប់ {name}').replace('{name}', foldedIntoName))
        : (selected ? t('product_updated') || 'Product updated' : t('product_created') || 'Product created'))
      if (renamedAlone) notify(tr('product_renamed_alone', 'Saved for this product only. The other products were not renamed.', 'បានរក្សាទុកសម្រាប់ផលិតផលនេះប៉ុណ្ណោះ។ ផលិតផលផ្សេងទៀតមិនបានប្ដូរឈ្មោះទេ។'), 'warning')

      // Do not keep ProductForm mounted behind best-effort enrichment, but do
      // not close it here either: resolving onSave hands that ordered close to
      // ProductForm after it has synchronously marked itself clean.
      void (async () => {
        try {
          const latestProducts = await fetchProductsByIds([targetProductId])
          assertAuthority()
          const latestProductsById = buildProductIdMap(latestProducts || [])
          const latestProductSnapshot = selected
            ? cloneHistorySnapshot(
                latestProductsById.get(targetProductId)
                || { ...payload, id: targetProductId },
              )
            : resolveCreatedHistorySnapshot({
                result: { id: createdProductId },
                latestItems: latestProducts,
                clientRequestId: createRequestId,
                fallbackSnapshot: { ...payload, id: createdProductId },
              }).snapshot

          if (previousSnapshot && targetProductId) {
            // A field shown masked (a supplier saved under a number) that the edit changed cannot be put back from a masked snapshot.
            const undoBlocked = undoNeedsHiddenValue(previousSnapshot, latestProductSnapshot)
            // Undo and Redo touch only what this save changed in the form.
            const sent = () => Object.keys(payload).filter((key) => JSON.stringify((payload as ProductRecord)[key] ?? '') !== JSON.stringify(seenRow?.[key] ?? ''))
            // A rename carried to the other products of the name is undone for all of them or not offered.
            const carried = (payload as ProductRecord).__rename_scope === 'group' && String(previousSnapshot.name || '') !== String(latestProductSnapshot.name || '')
            const { carriedRenameSnapshots } = await loadProductWriteHelpers()
            const others = carried ? carriedRenameSnapshots(renamedRows, targetProductId, latestProductSnapshot.name) : { before: [], after: [] }
            const only = (productId: number) => productId === targetProductId ? sent() : ['name']
            // "Rename the brand everywhere" has its own History record; undoing this product alone would leave it unable to.
            const brandCarried = (payload as ProductRecord).__brand_scope === 'all' && !brandKept
            if (others && !brandCarried) actionHistory.pushAction({
              label: `Edit product ${previousSnapshot.name || latestProductSnapshot.name || ''}`.trim(),
              undoRefused: undoBlocked,
              undo: undoBlocked ? () => { throw new Error(tr('contact_undo_phone_hidden', UNDO_HIDDEN_VALUE_FALLBACK)) } : () => restoreProductSnapshots([previousSnapshot, ...others.before], [latestProductSnapshot, ...others.after], only),
              redo: () => restoreProductSnapshots([latestProductSnapshot, ...others.after], [previousSnapshot, ...others.before], only),
            })
          } else if (latestProductSnapshot?.id && !foldedIntoName) {
            // Not for a create that folded into an existing product: nothing was created, and the create's Undo is a
            // product delete that would remove the pre-existing survivor together with its stock.
            pushCreatedProductHistory(latestProductSnapshot, `Add product ${latestProductSnapshot.name || ''}`.trim())
          }

          if (targetProductId && latestProductSnapshot) {
            pinnedEditedProductsRef.current.set(Number(targetProductId), latestProductSnapshot as ProductRecord)
          }

          await load(true)
        } catch (enrichErr) {
          // Save already succeeded and the person's already been told so --
          // this is just the undo/redo snapshot and/or background refresh
          // not completing (commonly a superseded-search abort, which is
          // expected and harmless). Log it for debugging, don't alarm the
          // person about a save that went through fine.
          console.warn('[handleSaveWithGallery] post-save refresh/snapshot skipped:', enrichErr)
        }
      })()
    } catch (e) {
      console.error('[handleSaveWithGallery] error:', e)
      // A refused version: re-read the row so `selected` (and with it the
      // token the next press sends) is the version that won. The form keeps
      // the operator's edits -- its state hydrates only when the product id
      // changes (useStableHydratedState) -- so "review what won, then try
      // again" is one more press, not the same 409 forever. The list row is
      // patched too, so closing and reopening the form does not replay the
      // stale token from the list.
      if (selected?.id && isWriteConflictError(e)) {
        const conflictedId = selected.id
        void fetchProductsByIds([conflictedId])
          .then(([latest]) => {
            if (!latest) return
            patchProductRow(latest)
            if (productSaveFormRef.current.revision === formRevision) setSelected(latest)
          })
          .catch(() => {})
      }
      throw e instanceof Error ? e : new Error(getErrorMessage(e, 'Failed to save product'))
    } finally {
      finishSingleAction(productSaveInFlightRef)
    }
  }

  // Opens DeleteConfirmModal for the bulk selection instead of running the
  // delete directly -- the actual delete logic moved to
  // runBulkDeleteConfirmed below, called once the modal's Delete button is
  // clicked. beginSingleAction's guard now happens at confirm time, not at
  // open time, so opening/cancelling the modal repeatedly can't leave the
  // in-flight ref stuck.
  const handleBulkDelete = () => {
    if (!selectedVisibleIds.length || bulkActionBusy) return
    setPendingDelete({ ids: [...selectedVisibleIds] })
  }

  // Above this many selected rows, the per-id concurrent path above import
  // used for every bulk delete becomes the actual bottleneck this session's
  // 10k+ request was about -- see cloudflare/src/lib/bulkDeleteEngine.ts's
  // header. 300 lines up with D1_IMPORT_BATCH_CHUNK_SIZE (import's own
  // proven per-request chunk size) purely as a familiar reference point,
  // not a tuned threshold -- below it, the existing per-id flow's
  // in-browser progress and per-item undo/redo are worth keeping; above
  // it, a fire-and-poll job is the only path that stays fast and doesn't
  // risk the tab timing out or the person navigating away mid-delete.
  const BULK_DELETE_JOB_THRESHOLD = 300
  const [bulkDeleteJobStatus, setBulkDeleteJobStatus] = useState<BulkDeleteJobStatus | null>(null)

  const runBulkDeleteJobConfirmed = async (ids: EntityId[], reason: string) => {
    if (!beginSingleAction(bulkActionInFlightRef, { blocked: bulkActionBusy })) return
    setBulkActionBusy(true)
    setDeleteConfirmBusy(true)
    try {
      const { jobId, totalCount } = await productApi.startBulkDeleteJob(ids, reason)
      setBulkDeleteJobStatus({ id: jobId, status: 'pending', totalCount, processedCount: 0, failedCount: 0, lastError: null })
      // No per-item undo/redo for a job-path delete -- keeping 10k+
      // snapshots in memory (the whole point of runBulkDeleteConfirmed's
      // snapshotProductsByIds above, at this scale) defeats the purpose of
      // batching in the first place. The modal closes immediately; the job
      // keeps running server-side and the progress toast (rendered off
      // bulkDeleteJobStatus, near the bulk toolbar) tracks it to
      // completion even if this component unmounts, since it's a server
      // job either way, not something that needs Products.tsx open.
      setPendingDelete(null)
      setDetailProduct(null)
      notify(`Deleting ${totalCount.toLocaleString()} products in the background…`)
      let status = await productApi.getBulkDeleteJobStatus(jobId)
      while (status.status === 'pending' || status.status === 'processing') {
        setBulkDeleteJobStatus(status)
        await new Promise((resolve) => setTimeout(resolve, 1500))
        status = await productApi.getBulkDeleteJobStatus(jobId)
      }
      setBulkDeleteJobStatus(status)
      setSelectedIds(new Set())
      await load(true)
      if (status.status === 'cancelled') {
        notify(`Cancelled -- ${status.processedCount.toLocaleString()} of ${status.totalCount.toLocaleString()} were already deleted`, 'warning')
      } else if (status.status === 'failed') {
        notify(localizeBranchRuleError(status.lastError, t) || 'Bulk delete failed', 'error')
      } else if (status.failedCount) {
        notify(`Deleted ${(status.processedCount - status.failedCount).toLocaleString()}, ${status.failedCount.toLocaleString()} failed`, 'warning')
      } else {
        notify(`${status.processedCount.toLocaleString()} products deleted`)
      }
    } catch (e) {
      notify(getErrorMessage(e, 'Failed to start bulk delete'), 'error')
    } finally {
      finishSingleAction(bulkActionInFlightRef)
      setBulkActionBusy(false)
      setDeleteConfirmBusy(false)
      setPendingDelete(null)
    }
  }

  const runBulkDeleteConfirmed = async (ids: EntityId[], reason: string) => {
    if (ids.length > BULK_DELETE_JOB_THRESHOLD) return runBulkDeleteJobConfirmed(ids, reason)
    if (!beginSingleAction(bulkActionInFlightRef, { blocked: bulkActionBusy })) return
    const snapshots = snapshotProductsByIds(ids)
    const snapshotById = buildProductIdMap(snapshots)
    setBulkActionBusy(true)
    setDeleteConfirmBusy(true)
    try {
      const deletionRun = await runConcurrentTasks<EntityId, ProductApiResponse>(ids, async (id: EntityId) => {
        const result = await runProductDeleteMutation(() => productApi.deleteProduct(id, reason, snapshotById.get(Number(id))?.updated_at), 'Delete product')
        if (result?.success === false) throw new Error(result.error || 'Failed to delete product')
        return result || {}
      })
      const { failed, failedIds } = summarizeProductRun(deletionRun)
      const pendingIds = deletionRun.successes
        .filter((entry) => entry.value?.pending === true)
        .map((entry) => Number(entry.item))
      const deletedIds = deletionRun.successes
        .filter((entry) => entry.value?.pending !== true)
        .map((entry) => Number(entry.item))
      setDetailProduct((current) => (current && deletedIds.includes(Number(current.id)) ? null : current))
      const serverReceiptIds = deletionRun.successes
        .filter((entry) => entry.value?.pending !== true && Number(entry.value?.action_history_id || 0) > 0)
        .map((entry) => Number(entry.item))
      const legacyDeletedIds = deletedIds.filter((id) => !serverReceiptIds.includes(id))
      const done = deletedIds.length
      setSelectedIds(new Set([...failedIds, ...pendingIds]))
      await load(true)
      if (serverReceiptIds.length) await actionHistory.refreshServerItems()
      const deletedSnapshots = snapshots.filter((snapshot) => legacyDeletedIds.includes(Number(snapshot?.id || 0)))
      if (deletedSnapshots.length) {
        let restoredEntries: RestoredProductEntry[] = []
        // F2: a product removed with stock on hand is never re-created here.
        const removedWithStock = deletedSnapshots.some((snapshot) => snapshotHoldsStock(snapshot))
        actionHistory.pushAction({
          label: `Delete ${deletedSnapshots.length} product${deletedSnapshots.length === 1 ? '' : 's'}`,
          undoRefused: removedWithStock,
          undo: removedWithStock ? () => refuseStockUndo('removed_with_stock') : async () => {
            restoredEntries = await restoreDeletedProducts(deletedSnapshots)
          },
          redo: async () => {
            const idsToDelete = restoredEntries.length
              ? normalizePositiveProductIds(restoredEntries, (entry) => entry.restoredId)
              : normalizePositiveProductIds(deletedSnapshots, (snapshot) => snapshot.id)
            const latestById = buildProductIdMap(await fetchProductsByIds(idsToDelete))
            const redoRun = await runConcurrentTasks<EntityId, void>(idsToDelete, async (id: EntityId) => {
              const result = await runProductDeleteMutation(() => productApi.deleteProduct(id, reason, latestById.get(Number(id))?.updated_at), 'Re-delete product')
              if (result?.success === false) throw new Error(result.error || 'Failed to re-delete product')
            })
            if (redoRun.failures.length) throw new Error(getErrorMessage(redoRun.failures[0]?.error, 'Failed to re-delete product'))
            await load(true)
          },
        })
      }
      if (pendingIds.length || failed) {
        notify(`Deleted ${done}, ${pendingIds.length} pending review, ${failed} failed`, 'warning')
      } else notify(`${done} product${done > 1 ? 's' : ''} deleted`)
    } catch (e) {
      // Matches runSingleDeleteConfirmed's catch/notify pattern (see above).
      // Before this fix, an error outside the per-id runConcurrentTasks loop
      // itself -- e.g. load(true) failing after the deletes went through, or
      // summarizeProductRun/actionHistory.pushAction throwing -- had no catch
      // here at all and surfaced no toast, unlike the single-delete path.
      // That gap is the concrete "silent-skip" mismatch between the two UX
      // paths: per-item failures were always reported via the notify above,
      // but a non-per-item failure was previously swallowed silently.
      notify(getErrorMessage(e, 'Bulk delete failed'), 'error')
    } finally {
      finishSingleAction(bulkActionInFlightRef)
      setBulkActionBusy(false)
      setDeleteConfirmBusy(false)
      setPendingDelete(null)
    }
  }

  const handleBulkOutOfStock = async () => {
    if (!selectedVisibleIds.length || bulkActionBusy) return
    // Every branch's stock of every selected product goes to 0 (the pin below
    // zeroes stock_quantity and each branch_stock row), so the before is the
    // selection's total on hand.
    const stockBefore = selectedVisibleIds.reduce((sum, id) => sum + (Number(productsById.get(Number(id))?.stock_quantity) || 0), 0)
    const wanted = selectedVisibleIds.map((id) => ({ productId: Number(id), shown: Number(productsById.get(Number(id))?.stock_quantity) || 0 }))
    const words = await askStockKindNote({
      title: tr('bulk_out_of_stock', 'Set No Stock'),
      items: [
        { label: tr('products', 'Products'), value: selectedVisibleCount },
        { label: tr('quantity', 'Quantity'), value: `${stockBefore.toLocaleString()} → 0` },
      ],
      confirmLabel: tr('bulk_out_of_stock', 'Set No Stock'),
      initial: pendingClearRef.current.get(JSON.stringify(wanted.slice(0, 100)))?.words,
    })
    if (!words) return
    const snapshots = snapshotProductsByIds(selectedVisibleIds)
    setBulkActionBusy(true)
    try {
      const { stockWriteRefusalText } = await loadProductWriteHelpers()
      // The server takes 100 products at a time (a page of name groups can hold more). Each part is emptied whole or
      // not at all, has its own History entry, and keeps its id until the server answers for certain.
      let done = 0
      let changed = 0
      let replayed = false
      let refusal = ''
      let answered = true
      for (let at = 0; at < wanted.length && !refusal; at += 100) {
        const part = wanted.slice(at, at + 100)
        const key = JSON.stringify(part)
        // Unanswered before: the same words are the same request. Other words are a new one; it can only take out what is still there.
        const unanswered = pendingClearRef.current.get(key)
        const id = unanswered && unanswered.words.reason === words.reason && unanswered.words.note === words.note ? unanswered.id : createClientRequestId('clear')
        pendingClearRef.current.set(key, { id, words })
        try {
          const result = await runProductStockMutation(
            () => productApi.clearStock({ client_request_id: id, ...stockKindNoteWire(words, 'reason-note'), products: part }),
            'Set products to no stock',
          )
          pendingClearRef.current.delete(key)
          done += part.length
          changed += Number(result?.changed) || 0
          replayed = replayed || !!result?.replayed
        } catch (error) {
          const failure = error as { status?: number; code?: string }
          const status = Number(failure?.status) || 0
          answered = status >= 400 && status < 500 && failure.code !== 'stock_request_in_flight'
          // A reload may have dropped the id while this request was out: an unknown outcome keeps it.
          if (answered) pendingClearRef.current.delete(key)
          else pendingClearRef.current.set(key, { id, words })
          refusal = stockWriteRefusalText(error, tr)
        }
      }
      const doneIds = new Set(wanted.slice(0, done).map((entry) => entry.productId))
      // Pin before the reload: an active "In stock" filter would otherwise drop the rows at once.
      for (const snapshot of snapshots) {
        if (!snapshot?.id || !doneIds.has(Number(snapshot.id))) continue
        const zeroedBranchStock = Array.isArray(snapshot.branch_stock)
          ? snapshot.branch_stock.map((entry) => ({ ...entry, quantity: 0 }))
          : snapshot.branch_stock
        pinnedEditedProductsRef.current.set(Number(snapshot.id), { ...snapshot, stock_quantity: 0, branch_stock: zeroedBranchStock } as ProductRecord)
      }
      if (done) setSelectedIds(new Set(wanted.slice(done).map((entry) => entry.productId)))
      // No reload after an unknown outcome: it would drop the id a repeat needs.
      if (answered) await load(true)
      if (changed) {
        // The page's own Undo must not reach past this to an earlier action.
        actionHistory.forgetPageActions()
        await actionHistory.refreshServerItems()
      }
      if (refusal) {
        notify(done
          ? tr('product_clear_partly_done', '{done} product(s) done. {left} not done and still selected: {error}', 'បានធ្វើ {done} ផលិតផល។ {left} មិនទាន់បានធ្វើ ហើយនៅតែជ្រើស៖ {error}')
            .replace('{done}', String(done)).replace('{left}', String(wanted.length - done)).replace('{error}', refusal)
          : refusal, 'warning')
        return
      }
      notify(
        changed || replayed
          ? `${changed} product(s) set to no stock`
          : tr('product_already_out_of_stock', 'Stock is already 0.', 'អស់ស្តុករួចហើយ។'),
        'success',
      )
    } finally {
      setBulkActionBusy(false)
    }
  }

  const handleBulkChangeBranch = async (branchId: EntityId) => {
    if (!selectedVisibleIds.length || !branchId || bulkActionBusy) return
    const branch = branchesById.get(String(branchId))
    if (!branch) return
    // Where the stock sits now, from the same plan moveProductsToBranch
    // follows, so the review shows from -> to and not only the destination.
    const { buildProductBranchMovePlan } = await loadProductWriteHelpers()
    const sourceBranchNames = new Set<string>()
    let skippedCount = 0
    for (const id of selectedVisibleIds) {
      const plan = buildProductBranchMovePlan(productsById.get(Number(id)) || {}, branchId)
      if (plan?.action === 'transfer') sourceBranchNames.add(String(branchesById.get(String(plan.fromBranchId))?.name || `#${plan.fromBranchId}`))
      // No stock anywhere: nothing to move, so the row is left out, not failed.
      if (plan?.action === 'initialize') skippedCount += 1
    }
    if (!(await askToConfirm({
      title: tr('bulk_change_branch', 'Change Branch'),
      items: [
        { label: tr('products', 'Products'), value: selectedVisibleCount },
        { label: tr('source_branch', 'Source Branch'), value: [...sourceBranchNames].join(', ') || '—' },
        { label: tr('destination_branch', 'Destination branch'), value: branch.name },
        ...(skippedCount ? [{ label: tr('bulk_branch_skipped_label', 'Skipped (no stock)'), value: skippedCount }] : []),
      ],
      confirmLabel: tr('bulk_change_branch', 'Change Branch'),
    }))) return
    setBulkActionBusy(true)
    try {
      const { done, failedIds, skippedIds, groups } = await moveProductsToBranch(selectedVisibleIds, branchId, 'Bulk branch change')
      const failed = failedIds.length
      // A failed row and a skipped one both stay selected, so the person sees which products did not move.
      setSelectedIds(new Set([...failedIds, ...skippedIds]))
      const movedAny = groups.some((group) => group.moved)
      // The page's own Undo must not reach past this to an earlier action.
      if (movedAny) actionHistory.forgetPageActions()
      const sourceName = (id: number) => String(branchesById.get(String(id))?.name || `#${id}`)
      // With two source branches, or a refusal, say what moved and what did not, by branch.
      const movedMessage = groups.length > 1 || failed
        ? groups.flatMap((group) => [
          group.moved ? tr('product_branch_moved_from', '{count} product(s) moved from {branch}.', 'ផលិតផល {count} បានផ្ទេរពី {branch}។')
            .replace('{count}', String(group.moved)).replace('{branch}', sourceName(group.fromBranchId)) : '',
          group.left ? tr('product_branch_not_moved_from', '{count} product(s) not moved from {branch}: {error}', 'ផលិតផល {count} មិនបានផ្ទេរពី {branch}៖ {error}')
            .replace('{count}', String(group.left)).replace('{branch}', sourceName(group.fromBranchId)).replace('{error}', group.error) : '',
        ]).filter(Boolean).join(' ') || `${done} product(s) moved to "${branch.name}", ${failed} failed`
        : `${done} product(s) branch updated to "${branch.name}"`
      const skippedMessage = skippedIds.length
        ? tr('bulk_branch_skipped_note', '{count} product(s) with no stock were skipped.').replace('{count}', String(skippedIds.length))
        : ''
      const summary = skippedMessage && !done && !failed ? skippedMessage : [movedMessage, skippedMessage].filter(Boolean).join(' ')
      // The Undo of a transfer is the server's own entry, listed under Branches: say so.
      const where = tr('product_undo_where_branch_history', 'Undo the stock transfer from Branches → History.', 'ត្រឡប់ការផ្ទេរស្តុកវិញពី សាខា → ប្រវត្តិ។')
      notify([summary, movedAny ? where : ''].filter(Boolean).join(' '), failed || skippedIds.length ? 'warning' : 'success')
    } finally {
      setBulkActionBusy(false)
    }
  }

  // The select-mode stock panel queues the selected products as Items, in the
  // panel's mode and quantity; the session reviews and commits them.
  const openBulkStockSession = () => {
    if (!selectedVisibleIds.length) return
    const mode: StockMode = bulkEditForm.action === 'remove' || bulkEditForm.action === 'set' ? bulkEditForm.action : 'add'
    const quantity = Math.max(0, Number(bulkEditForm.qty ?? 1) || 0)
    const lines = selectedVisibleIds.flatMap((id) => {
      const product = productsById.get(Number(id))
      return product ? [{ product: { ...product, id: product.id ?? id }, quantity, mode }] : []
    })
    if (lines.length) setStockSession({ mode, lines })
  }

  // Opens DeleteConfirmModal for a single product instead of deleting
  // immediately -- actual delete moved to runSingleDeleteConfirmed below.
  const handleDelete = (p: ProductRecord) => {
    if (!beginSingleAction(productDeleteInFlightRef)) return
    setPendingDelete({ ids: [p.id as EntityId] })
  }

  const runSingleDeleteConfirmed = async (p: ProductRecord, reason: string) => {
    setDeleteConfirmBusy(true)
    try {
      const snapshot = cloneHistorySnapshot(p)
      const result = await runProductDeleteMutation(() => productApi.deleteProduct(p.id || 0, reason, p.updated_at), 'Delete product')
      if (result?.success === false) throw new Error(result.error || 'Failed to delete product')
      if (result?.pending === true) {
        notify('Product removal submitted for review')
        return
      }
      await load(true)
      if (Number(result?.action_history_id || 0) > 0) {
        await actionHistory.refreshServerItems()
        notify('Product deleted')
        setDetailProduct(null)
        return
      }
      let restoredEntries: RestoredProductEntry[] = []
      // F2: a product removed with stock on hand is never re-created here.
      const removedWithStock = snapshotHoldsStock(snapshot)
      actionHistory.pushAction({
        label: `Delete product ${snapshot.name || ''}`.trim(),
        undoRefused: removedWithStock,
        undo: removedWithStock ? () => refuseStockUndo('removed_with_stock') : async () => {
          restoredEntries = await restoreDeletedProducts([snapshot])
        },
        redo: async () => {
          const targetId = Number(restoredEntries[0]?.restoredId || snapshot.id || 0)
          if (!targetId) return
          const [latest] = await fetchProductsByIds([targetId])
          const result = await runProductDeleteMutation(() => productApi.deleteProduct(targetId, reason, latest?.updated_at), 'Delete product again')
          if (result?.success === false) throw new Error(result.error || 'Failed to delete product again')
          await load(true)
        },
      })
      notify('Product deleted')
      setDetailProduct(null)
    } catch(e) { notify(getErrorMessage(e, 'Failed'), 'error') }
    finally {
      finishSingleAction(productDeleteInFlightRef)
      setDeleteConfirmBusy(false)
      setPendingDelete(null)
    }
  }

  // Single entry point for DeleteConfirmModal's confirm button -- dispatches
  // to the single- or bulk-delete runner based on how many ids are pending,
  // since the two paths differ in their action-history label/notify text
  // and in clearing detailProduct (single only), not just quantity.
  const runPendingDeleteConfirmed = async (reason: string) => {
    const ids = pendingDelete?.ids || []
    if (!ids.length) return
    if (ids.length === 1) {
      const product = snapshotProductsByIds(ids)[0]
      if (product) await runSingleDeleteConfirmed(product, reason)
      else setPendingDelete(null)
      return
    }
    await runBulkDeleteConfirmed(ids, reason)
  }

  // Retroactive catalog cleanup (see routes/products.ts POST /merge-duplicates):
  // folds products that were already imported as separate rows -- identical
  // in every identity field except which branch's stock landed on which row
  // -- into a single row per group, tagging the move in inventory history
  // and the audit log rather than silently deleting anything. Opens the
  // detailed MergeDuplicatesReviewModal (safeguards/edge cases spelled out,
  // requires an explicit acknowledgement checkbox) instead of the old plain
  // window.confirm() -- see that component's own comment on why this isn't
  // a live preview of which products will merge yet.
  const openMergeDuplicatesReview = () => {
    if (mergeDuplicatesBusy) return
    setMergeDuplicatesScope(null)
    setMergeDuplicatesReviewOpen(true)
  }

  const openLeadingZeroMergeReview = () => {
    if (mergeDuplicatesBusy) return
    leadingZeroRequestGenerationRef.current += 1
    leadingZeroPreviewGenerationRef.current += 1
    mergeCostReviewRef.current = null
    leadingZeroManifestRef.current = null
    leadingZeroConfirmedGroupsRef.current = null
    setMergeDuplicatesRecovery(null)
    setMergeDuplicatesScope('leading_zero')
    setMergeDuplicatesReviewOpen(true)
  }

  // Feeds MergeDuplicatesReviewModal's real preview list -- calls the new
  // read-only GET /api/products/merge-duplicates/preview (see that route's
  // comment for why this is a separate GET rather than a dryRun flag on
  // the POST below). Left as a thin passthrough here rather than the
  // modal importing productWriteTransport.ts directly, same as every
  // other product mutation on this page going through `productApi` so
  // there's one place (the ProductApi type above) that has to know the
  // transport layer exists.
  const loadMergeDuplicatesPreview = async (signal: AbortSignal) => {
    const actorScope = captureActorReadScope('products:leading-zero-merge')
    const previewGeneration = ++leadingZeroPreviewGenerationRef.current
    const preview = validateMergeDuplicatesPreviewResponse(
      await productApi.previewMergeDuplicates({ signal, ...(mergeDuplicatesScope ? { scope: mergeDuplicatesScope } : {}) }),
    )
    if (!isActorReadScopeCurrent(actorScope, false) || previewGeneration !== leadingZeroPreviewGenerationRef.current) {
      throw Object.assign(new Error('Preview belongs to an earlier account or request.'), { name: 'AbortError', code: 'stale_read_scope' })
    }
    mergeCostReviewRef.current = preview.costReview ?? null
    if (mergeDuplicatesScope === 'leading_zero') {
      leadingZeroManifestRef.current = preview.applyManifest || null
      if (!leadingZeroConfirmedGroupsRef.current) {
        leadingZeroConfirmedGroupsRef.current = new Map(preview.groups
          .filter((group) => group.mergeable)
          .map((group) => [group.canonicalId, [group.canonicalId, ...group.duplicates.map((duplicate) => duplicate.id)].sort((a, b) => a - b).join(',')]))
      }
    }
    return preview
  }

  const handleLeadingZeroMerge = async () => {
    if (mergeDuplicatesBusy || leadingZeroWriteInFlightRef.current || mergeDuplicatesScope !== 'leading_zero') return
    const initialAllowed = leadingZeroConfirmedGroupsRef.current
    const costReview = mergeCostReviewRef.current
    if (canViewCosts && !costReview) return
    let manifest = leadingZeroManifestRef.current
    if (!initialAllowed || !manifest?.groups.length) return
    const controller = new AbortController()
    mergeDuplicatesAbortRef.current = controller
    const actorScope = captureActorReadScope('products:leading-zero-merge')
    const requestGeneration = ++leadingZeroRequestGenerationRef.current
    const requestIsCurrent = () => (
      requestGeneration === leadingZeroRequestGenerationRef.current
      && mergeDuplicatesAbortRef.current === controller
      && isActorReadScopeCurrent(actorScope, false)
    )
    const requestId = `product-leading-zero-merge_${globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`
    let mergedGroups = 0
    let mergedProducts = 0
    leadingZeroWriteInFlightRef.current = true
    setMergeDuplicatesBusy(true)
    const manifestWasConfirmed = (candidate: ValidatedLeadingZeroMergeManifest): boolean => candidate.groups.every((group) =>
      initialAllowed.get(group.keeper_id) === [...group.member_ids].sort((a, b) => a - b).join(','))
    try {
      let calls = 0
      while (manifest.groups.length) {
        calls += 1
        if (calls > initialAllowed.size || !manifestWasConfirmed(manifest)) {
          throw new Error(t('merge_leading_zero_scope_changed') || 'The leading-zero candidate set changed. Review it again before continuing.')
        }
        const result = await productApi.mergeDuplicates({ requestId, signal: controller.signal, manifest, ...(costReview ? { costReview } : {}) }) as MergeDuplicateProductsResult | undefined
        if (!requestIsCurrent()) return
        if (result?.success === false) throw new Error(result.error || 'Failed to merge leading-zero barcode duplicates')
        mergedGroups += Math.max(0, Number(result?.mergedGroups || 0))
        mergedProducts += Math.max(0, Number(result?.mergedProducts || 0))
        if (result?.interrupted || Number(result?.undoPendingCount || 0) > 0 || (result?.refusals?.length || 0) > 0) {
          notify(result?.error || result?.refusals?.[0]?.error
            || 'The safe merge stopped. Review the refreshed candidates before continuing.', 'error')
          await load(true)
          if (!requestIsCurrent()) return
          setMergeDuplicatesReviewOpen(false)
          setMergeDuplicatesScope(null)
          return
        }
        const refreshed = validateMergeDuplicatesPreviewResponse(
          await productApi.previewMergeDuplicates({ signal: controller.signal, scope: 'leading_zero' }),
        )
        if (!requestIsCurrent()) return
        if (refreshed.scope !== 'leading_zero' || !refreshed.applyManifest) {
          throw new Error('The server did not return a scoped leading-zero preview.')
        }
        manifest = refreshed.applyManifest
        leadingZeroManifestRef.current = manifest
      }
      notify(
        (t('merged_duplicate_products_summary') || 'Merged {products} duplicate product(s) into {groups} row(s)')
          .replace('{products}', String(mergedProducts))
          .replace('{groups}', String(mergedGroups)),
      )
      await load(true)
      if (!requestIsCurrent()) return
      setMergeDuplicatesReviewOpen(false)
      setMergeDuplicatesScope(null)
    } catch (error) {
      if (!requestIsCurrent()) return
      const detail = getErrorMessage(error, 'The leading-zero merge stopped')
      if (!controller.signal.aborted) notify(detail, 'error')
      await productApi.invalidateProductReadCacheForReconciliation().catch(() => undefined)
      if (!requestIsCurrent()) return
      await load(true).catch(() => undefined)
      if (!requestIsCurrent()) return
      setMergeDuplicatesRecovery({ requestId, mergedGroups, mergedProducts, detail })
      setMergeDuplicatesReviewOpen(false)
      setMergeDuplicatesScope(null)
    } finally {
      if (!requestIsCurrent()) return
      leadingZeroWriteInFlightRef.current = false
      if (mergeDuplicatesAbortRef.current === controller) mergeDuplicatesAbortRef.current = null
      setMergeDuplicatesBusy(false)
    }
  }

  const handleMergeDuplicates = async () => {
    if (mergeDuplicatesBusy) return
    const costReview = mergeCostReviewRef.current
    if (canViewCosts && !costReview) return
    const controller = new AbortController()
    mergeDuplicatesAbortRef.current = controller
    const requestId = `product-merge_${globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`
    setMergeDuplicatesBusy(true)
    let calls = 0
    let callCeiling = 1
    let mergedGroups = 0
    let mergedProducts = 0
    let undoPendingCount = 0
    const processedCaseKeys = new Set<string>()
    const refusalsByCase = new Map<string, NonNullable<MergeDuplicateProductsResult['refusals']>[number]>()
    let completed = false
    try {
      while (calls < callCeiling) {
        // Count the attempt before awaiting it. apiFetch owns an internal
        // timeout controller, so a timed-out write does not necessarily mark
        // this caller's controller aborted even though the server may already
        // have committed complete atomic cases. Every started POST therefore
        // takes the authoritative reload path on an unknown outcome.
        calls += 1
        const result = await productApi.mergeDuplicates({ requestId, signal: controller.signal, ...(costReview ? { costReview } : {}) }) as MergeDuplicateProductsResult | undefined
        if (result?.success === false) throw new Error(result.error || 'Failed to merge duplicate products')
        mergedGroups += Number(result?.mergedGroups || 0)
        mergedProducts += Number(result?.mergedProducts || 0)
        undoPendingCount += Math.max(0, Number(result?.undoPendingCount || 0))
        for (const key of Array.isArray(result?.processedCaseKeys) ? result.processedCaseKeys : []) {
          if (key) processedCaseKeys.add(String(key))
        }
        for (const refusal of Array.isArray(result?.refusals) ? result.refusals : []) {
          const key = String(refusal?.caseKey || `${refusal?.mergedId || 'unknown'}:${refusal?.code || refusal?.error || 'refused'}`)
          refusalsByCase.set(key, refusal)
        }
        if (mergeDuplicateChunkRequiresManualResume(result)) {
          const savedSummary = (t('merge_duplicates_partial_saved') || 'Saved {products} duplicate product(s) in {groups} completed group(s).')
            .replace('{products}', String(mergedProducts))
            .replace('{groups}', String(mergedGroups))
          const resumeMessage = result.interruptionCode === 'merge_infrastructure_interrupted'
            ? (t('merge_duplicates_partial_busy') || 'The database became busy after completed groups were saved. Review the refreshed preview and choose Merge again to continue.')
            : (t('merge_duplicates_partial_resume') || 'Processing stopped safely before another group started. Review the refreshed preview and choose Merge again to continue.')
          const undoWarning = undoPendingCount > 0
            ? (t('merge_duplicates_undo_unavailable') || 'Merges were committed, but Undo is unavailable for {count} case(s) because their recovery records did not finish saving.')
              .replace('{count}', String(undoPendingCount))
            : ''
          notify([savedSummary, resumeMessage, undoWarning].filter(Boolean).join(' '),
            result.interruptionCode === 'merge_infrastructure_interrupted' ? 'error' : 'info')
          await load(true)
          setMergeDuplicatesRecovery(null)
          setMergeDuplicatesReviewOpen(false)
          return
        }
        if (result?.interruptionCode === 'merge_budget_reached') {
          if (!mergeDuplicateChunkCanContinueAutomatically(result)) {
            throw new Error(result?.error || 'Duplicate merge stopped before the remaining products were processed. Retry to continue safely.')
          }
          callCeiling = Math.max(callCeiling, calls + result.maxAdditionalRequests)
          continue
        }
        if (result?.complete) {
          completed = true
          break
        }
        if (result?.blockedOnly) {
          // The confirmed scan evaluated everything it could, but explicitly
          // refused cases still exist. Finish this run so their concrete
          // reasons reach the summary without claiming the catalog is clean.
          completed = true
          break
        }

        const remainingBefore = Number(result?.remainingProductsBefore)
        const remaining = Number(result?.remainingProducts)
        const madeProgress = result?.madeProgress === true
        if (result?.stalled || !madeProgress || !Number.isFinite(remainingBefore)
          || !Number.isFinite(remaining) || remaining >= remainingBefore) {
          throw new Error(result?.error || 'Duplicate merge stopped because the catalog did not make progress. Review the remaining products and retry.')
        }
        const additional = Math.max(0, Math.floor(Number(result?.maxAdditionalRequests || 0)))
        callCeiling = calls + additional
        if (additional === 0) {
          throw new Error('Duplicate merge stopped before the remaining products were processed. Retry to continue safely.')
        }
      }
      if (!completed) throw new Error('Duplicate merge reached its safe request limit. Retry to continue with the remaining products.')

      // What the run deliberately did NOT do. A refusal is a DECISION -- two
      // costs too far apart to be one cost, or a stock-in session that can
      // still be undone -- and reporting plain success over it tells the
      // operator the catalog is clean when pairs are still waiting for them.
      // Same shape the Conflicts tab's bulk merge already reports: the count,
      // plus the first refusal's own sentence, which is the half that says
      // what to do about it.
      const refusals = Array.from(refusalsByCase.values())
      const firstRefusal = refusals.find((r) => r?.error)?.error || ''
      const refusalNote = refusals.length
        ? [
          (t('merge_duplicates_refused_count') || '{count} pair(s) were left alone')
            .replace('{count}', String(refusals.length)),
          firstRefusal,
        ].filter(Boolean).join('. ')
        : ''
      const undoWarning = undoPendingCount > 0
        ? (t('merge_duplicates_undo_unavailable') || 'Merges were committed, but Undo is unavailable for {count} case(s) because their recovery records did not finish saving.')
          .replace('{count}', String(undoPendingCount))
        : ''
      if (!mergedGroups) {
        notify([refusalNote || t('no_duplicate_products_found') || 'No duplicate products found', undoWarning].filter(Boolean).join('. '),
          refusals.length || undoPendingCount ? 'info' : undefined)
      } else {
        notify(
          [
            (t('merged_duplicate_products_summary') || 'Merged {products} duplicate product(s) into {groups} row(s)')
              .replace('{products}', String(mergedProducts))
              .replace('{groups}', String(mergedGroups)),
            refusalNote,
            undoWarning,
          ].filter(Boolean).join('. '),
          refusals.length || undoPendingCount ? 'info' : undefined,
        )
      }
      await load(true)
      setMergeDuplicatesRecovery(null)
      setMergeDuplicatesReviewOpen(false)
    } catch (e) {
      // A request can commit its atomic cases before a timeout or cancellation
      // reaches the client. Clear the old confirmed preview before any
      // reconciliation await so it cannot become confirmable again when the
      // busy flag drops. This records only responses the browser actually
      // received; it never guesses how much the failed request committed.
      const startedRun = calls > 0 || controller.signal.aborted
      const requestError = getErrorMessage(e, 'The duplicate merge request failed')
      if (startedRun) {
        setMergeDuplicatesRecovery({
          requestId,
          mergedGroups,
          mergedProducts,
          detail: requestError,
        })
        try {
          await productApi.invalidateProductReadCacheForReconciliation()
          await load(true)
        } catch (reconciliationError) {
          const reloadError = getErrorMessage(reconciliationError, 'The current products could not be reloaded')
          setMergeDuplicatesRecovery((current) => current?.requestId === requestId
            ? { ...current, detail: `${requestError}. ${reloadError}` }
            : current)
        }
      }
      const undoWarning = undoPendingCount > 0
        ? (t('merge_duplicates_undo_unavailable') || 'Merges were committed, but Undo is unavailable for {count} case(s) because their recovery records did not finish saving.')
          .replace('{count}', String(undoPendingCount))
        : ''
      if (!controller.signal.aborted) {
        const partialSummary = mergedGroups > 0
          ? (t('merged_duplicate_products_summary') || 'Merged {products} duplicate product(s) into {groups} row(s)')
            .replace('{products}', String(mergedProducts))
            .replace('{groups}', String(mergedGroups))
          : ''
        notify([
          partialSummary,
          undoWarning,
          requestError,
        ].filter(Boolean).join('. '), 'error')
      } else if (undoWarning) {
        notify(undoWarning, 'info')
      }
    } finally {
      if (mergeDuplicatesAbortRef.current === controller) mergeDuplicatesAbortRef.current = null
      setMergeDuplicatesBusy(false)
    }
  }

  // --- Exact-duplicate (same barcode + same name) flagging for list rows ---
  // (user spec item #3). The server answers for the products of this list the
  // same-barcode groups the Duplicates review tab lists (GET /api/products/
  // possible-duplicates?ids=), refined here to the members that also share a
  // name. Each product is asked once per products sync generation (a product
  // edited, merged or deleted anywhere broadcasts 'products'), so a page turn or
  // a search asks only for the rows it brings. It waits for this page to be active.
  // Gated by the same permission as the Duplicates tab and the merge tool.
  const [duplicateScanGeneration, setDuplicateScanGeneration] = useState(0)
  const duplicateScanRef = useRef<{ generation: number; ids: Set<number>; clusters: unknown[] } | null>(null)
  // Asked through the state, so the answer is for the rows on screen then, also when the page was turned meanwhile.
  const askForTwinsAgain = useCallback(() => setDuplicateScanGeneration((generation) => generation + 1), [])
  useEffect(() => {
    if (!syncChannelTs || syncChannelReason === 'cache-refresh' || syncChannelName !== 'products') return
    askForTwinsAgain()
  }, [askForTwinsAgain, syncChannelName, syncChannelReason, syncChannelTs])

  const refreshDuplicateClusters = useCallback(async () => {
    if (!canMergeDuplicates) { duplicateScanRef.current = null; setDuplicateClusters([]); return }
    if (duplicateScanRef.current?.generation !== duplicateScanGeneration) duplicateScanRef.current = { generation: duplicateScanGeneration, ids: new Set(), clusters: [] }
    const scan = duplicateScanRef.current
    const ids = products.map((product) => toProductId(product.id)).filter((id) => id > 0 && !scan.ids.has(id))
    if (!ids.length) return
    for (const id of ids) scan.ids.add(id)
    try {
      const payload = await getPossiblySameProducts({ ids })
      if (duplicateScanRef.current !== scan) return
      scan.clusters.push(...extractDuplicateClusters(payload))
      setDuplicateClusters([...scan.clusters])
    } catch {
      for (const id of ids) scan.ids.delete(id)
      // Non-fatal: flags simply don't appear this pass. The Duplicates tab
      // stays the authoritative review surface and shows its own error.
    }
  }, [canMergeDuplicates, duplicateScanGeneration, products])

  useEffect(() => {
    if (isActive || !canMergeDuplicates) void refreshDuplicateClusters()
  }, [canMergeDuplicates, isActive, refreshDuplicateClusters])

  const exactDuplicateIndex = useMemo(
    () => (canMergeDuplicates
      ? buildExactDuplicateIndex(extractDuplicateClusters(duplicateClusters))
      : new Map<number, ExactDuplicateInfo>()),
    [duplicateClusters, canMergeDuplicates],
  )

  // "Keep this": fold the OTHER members of this exact-duplicate group into the
  // chosen record (one pair per call, stopping on first failure so nothing
  // half-merges silently), then reload and re-sweep.
  // A twin that still holds stock asks what happens to it before anything is
  // written -- the SAME dialog and the same server call the Conflicts review
  // uses, so this list shortcut cannot be the quiet way round the question.
  const handleDuplicateKeepThis = useCallback(async (keepId: number, info: ExactDuplicateInfo) => {
    if (dupResolverBusyKey) return
    const others = info.members.filter((m) => Number(m.id) !== Number(keepId))
    if (!others.length) return
    const keeper = info.members.find((m) => Number(m.id) === Number(keepId)) || { id: keepId, name: null }
    setDupResolverBusyKey(info.key)
    try {
      let merged = 0
      for (const other of others) {
        const outcome = await mergeWithChoice(keeper, other)
        if (outcome === 'cancelled') break
        merged += 1
      }
      if (!merged) return
      notify(t('product_duplicate_merged') || 'Merged — stock, received-date records and images were carried onto the kept product')
      await load(true)
      askForTwinsAgain()
    } catch (e) {
      notify(getErrorMessage(e, t('merge_duplicate_failed') || 'Could not merge these records'), 'error')
    } finally {
      setDupResolverBusyKey(null)
    }
  }, [askForTwinsAgain, dupResolverBusyKey, load, mergeWithChoice, notify, t])

  // "Keep both": dismiss the pair's barcode cluster (these are genuinely different items), the false-positive escape hatch, and nothing else: a name or leading-zero ruling is keyed
  // wider than the pair and would silence rows the person never chose (keepBothPlan). When a name or leading-zero cluster still lists two or more of the group, the toast says it is still
  // in Conflicts. One re-read of the rulings after it.
  const handleDuplicateKeepBoth = useCallback(async (info: ExactDuplicateInfo) => {
    if (dupResolverBusyKey) return
    setDupResolverBusyKey(info.key)
    try {
      // The toast says whether another group still lists the pair, so this one needs every group.
      const clusters = extractDuplicateClusters(await getPossiblySameProducts())
      await keepBothDuplicate(clusters, info, notify, t, async () => askForTwinsAgain())
    } catch (e) {
      notify(getErrorMessage(e, t('dismiss_duplicate_failed') || 'Could not update this duplicate'), 'error')
    } finally {
      setDupResolverBusyKey(null)
    }
  }, [askForTwinsAgain, dupResolverBusyKey, notify, t])

  // Review-before-delete cleanup for products that have sat at 0 stock
  // across every branch for a while (progress.md part 91's spec, built
  // part 97). Same "thin passthrough through productApi" shape as the
  // merge-duplicates preview above -- the modal never talks to
  // productWriteTransport.ts directly.
  const openZeroQuantityCleanup = () => {
    if (zeroQuantityCleanupBusy) return
    setZeroQuantityCleanupOpen(true)
  }

  const loadZeroQuantityCandidates = async (thresholdDays?: number) => {
    const result = await productApi.previewZeroQuantityCandidates(thresholdDays) as {
      success?: boolean
      error?: string
      thresholdDays?: number
      checkedCount?: number
      totalCandidates?: number
      candidates?: ZeroQuantityCandidate[]
    } | undefined
    if (result?.success === false) throw new Error(result.error || 'Failed to load zero-quantity candidates')
    return {
      thresholdDays: Number(result?.thresholdDays ?? 30),
      checkedCount: Number(result?.checkedCount || 0),
      totalCandidates: Number(result?.totalCandidates || 0),
      candidates: Array.isArray(result?.candidates) ? result.candidates : [],
    }
  }

  const handleZeroQuantityDelete = async (ids: number[], thresholdDays?: number) => {
    if (zeroQuantityCleanupBusy || !ids.length) return undefined
    setZeroQuantityCleanupBusy(true)
    try {
      const result = await productApi.deleteZeroQuantityProducts(ids, thresholdDays) as {
        success?: boolean
        error?: string
        deletedCount?: number
        deletedIds?: number[]
        skipped?: Array<{ id: number; reason: string }>
      } | undefined
      if (result?.success === false) throw new Error(result.error || 'Failed to remove products')
      const deletedCount = Number(result?.deletedCount || 0)
      if (deletedCount > 0) {
        notify(
          (t('zero_quantity_cleanup_deleted_summary') || 'Removed {count} product(s)').replace('{count}', String(deletedCount)),
        )
        await load(true)
      }
      return result
    } catch (e) {
      notify(getErrorMessage(e, 'Failed'), 'error')
      return undefined
    } finally {
      setZeroQuantityCleanupBusy(false)
    }
  }

  // Attach Library photos to products by filename (routes/products.ts's
  // /wire-images preview + apply). Same "thin passthrough through
  // productApi" shape as the two cleanups above -- the modal never talks
  // to productWriteTransport.ts directly.
  //
  // This is the recovery path for a delete-and-reimport: a products reset
  // clears each product's link to its photo but leaves every file in the
  // Library, so after re-importing this is what puts the photos back.
  const openWireImages = () => {
    if (wireImagesBusy) return
    setWireImagesOpen(true)
  }

  const loadWireImagesPreview = async (): Promise<WireImagesPreview> => {
    const result = await productApi.previewWireImages() as (WireImagesPreview & { success?: boolean; error?: string }) | undefined
    if (result?.success === false) throw new Error(result.error || 'Failed to match library images')
    return {
      changes: Array.isArray(result?.changes) ? result.changes : [],
      counts: {
        libraryImages: Number(result?.counts?.libraryImages || 0),
        matched: Number(result?.counts?.matched || 0),
        unmatched: Number(result?.counts?.unmatched || 0),
        ambiguous: Number(result?.counts?.ambiguous || 0),
        wouldChange: Number(result?.counts?.wouldChange || 0),
        wouldReplace: Number(result?.counts?.wouldReplace || 0),
      },
      unmatched: Array.isArray(result?.unmatched) ? result.unmatched : [],
      ambiguous: Array.isArray(result?.ambiguous) ? result.ambiguous : [],
    }
  }

  const handleWireImages = async (changes: WireImageChange[]) => {
    if (wireImagesBusy || !changes.length) return undefined
    setWireImagesBusy(true)
    try {
      const result = await productApi.wireImages(changes) as { success?: boolean; error?: string; updated?: number; imagesAttached?: number } | undefined
      if (result?.success === false) throw new Error(result.error || 'Failed to attach images')
      if (Number(result?.updated || 0) > 0) await load(true)
      return result
    } catch (e) {
      notify(getErrorMessage(e, 'Failed'), 'error')
      return undefined
    } finally {
      setWireImagesBusy(false)
    }
  }

  const handleUnwireImages = async (productIds: number[]) => {
    if (wireImagesBusy || !productIds.length) return undefined
    setWireImagesBusy(true)
    try {
      const result = await productApi.unwireImages(productIds) as { success?: boolean; error?: string; cleared?: number } | undefined
      if (result?.success === false) throw new Error(result.error || 'Failed to detach images')
      if (Number(result?.cleared || 0) > 0) await load(true)
      return result
    } catch (e) {
      notify(getErrorMessage(e, 'Failed'), 'error')
      return undefined
    } finally {
      setWireImagesBusy(false)
    }
  }

  const catMap = useMemo<Record<string, LookupRecord>>(() => buildNameLookupMap(categories), [categories])
  const unitMap = useMemo<Record<string, LookupRecord>>(() => buildNameLookupMap(units), [units])
  const brandOptions = useMemo(
    () => buildProductBrandOptions(productFilterMeta.brands, String(settings?.product_brand_options || '[]')),
    [productFilterMeta.brands, settings?.product_brand_options],
  )
  const brandColorMap = useMemo<Record<string, string>>(
    () => Object.fromEntries(
      Object.entries(parseBrandColorMap(settings?.product_brand_color_map))
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    ),
    [settings?.product_brand_color_map],
  )
  const branchNameById = useMemo(() => buildBranchNameByIdMap(branches), [branches])
  const branchesById = useMemo(() => new Map((Array.isArray(branches) ? branches : []).map((branch) => [String(branch?.id), branch])), [branches])
  const [lightbox, setLightbox] = useState<ProductLightboxState>(null)
  const categoryOptions = useMemo(() => toLookupOptions(categories), [categories])
  // Category filter options: `categories` (the full lookup list, used for
  // category management) only loads lazily once the Filters panel is
  // opened, so on first open it's still empty and the Category section
  // vanished entirely while Brand/Supplier (sourced from productFilterMeta,
  // which loads eagerly with the product search) showed up immediately.
  // Falling back to productFilterMeta.categories -- already fetched by the
  // time products themselves are on screen -- keeps Category populated on
  // that same first render, same as Brand/Supplier; once the full lookup
  // list finishes loading it takes over (richer records, canonical order).
  const categoryFilterOptions = useMemo(
    () => (categories.length ? categories : (productFilterMeta.categories || []).map((name) => ({ name })))
      // Alphabetical by default, matching Brand (buildProductBrandOptions
      // already sorts) and Inventory's inventoryCategories -- previously
      // this rendered in whatever order the backend/lookup list happened
      // to return, which for the productFilterMeta fallback in particular
      // is just first-seen order across the current page of products, not
      // a stable or predictable ordering.
      .slice()
      .sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || ''))),
    [categories, productFilterMeta.categories],
  )
  // Hierarchical "Main - Sub" category filter rows: picking a bare
  // "Haircare" parent selects every real "Haircare - X" subcategory
  // alongside it, not just the flat "Haircare" value. Built here (a .tsx
  // file) rather than inside productMenuHelpers.ts because the row labels
  // are JSX -- that helper module's tests run under plain `node` with no
  // JSX transform, so it stays JSX-free and just accepts these pre-built
  // rows via `categoryOptions`. See components/shared/CategoryFilterOptions.tsx.
  const hierarchicalCategoryOptions = useMemo(
    () => buildHierarchicalCategoryFilterOptions({
      categoryNames: categoryFilterOptions.map((category) => String(category.name)),
      isSelected: (value) => isProductCategorySelected(catFilter, value),
      onToggle: (values, checked) => setCatFilter(toggleProductCategoryValues(catFilter, values, checked)),
      // Every row this builder produces always sets onClick, but the
      // shared FilterMenu.FilterOption type declares it optional (some
      // other FilterMenu consumers render disabled/actionless rows) --
      // productMenuHelpers.ts's local FilterOption keeps onClick required
      // since every option it builds has one, so this cast just bridges
      // that (accurate) narrowing at the boundary between the two files.
    }) as Array<{ id: string | number; label: ReactNode; title?: string; active?: boolean; onClick: () => void }>,
    [categoryFilterOptions, catFilter],
  )
  const unitOptions = useMemo(() => toLookupOptions(units), [units])
  const branchOptions = useMemo(() => toLookupOptions(branches), [branches])
  // {value,label} shape ManageBatchesModal's branch dropdown expects --
  // same construction Inventory.tsx uses for its own copy of this modal.
  const branchSelectOptions = useMemo(() => branches.map((branch) => ({
    value: String(branch.id),
    label: branch.name || String(branch.id),
  })), [branches])
  // Same fallback Inventory.tsx's own defaultBranch memo uses (is_default
  // flag, else first branch) -- ManageBatchesModal needs some branch
  // preselected on open, and this is the one other caller of that modal
  // already settled on.
  const defaultBranchId = useMemo(() => (
    String((branches.find((branch) => branch.is_default) || branches[0])?.id || '')
  ), [branches])
  const getBrandColor = useCallback(
    (brandName: unknown): string => brandColorMap[normalizeBrandLookup(brandName)] || '',
    [brandColorMap],
  )
  const getBranchSummaryLabel = useCallback(
    (product: Record<string, unknown>): string => buildProductBranchSummaryLabel(product, branchNameById),
    [branchNameById],
  )
  // Copy affordance for the product NAME, BRAND, SUPPLIER and BARCODE.
  // Called once here, not per row: the rows are drawn by a callback inside
  // ProductsListSurface's .map(), where a hook call would be a Rules-of-
  // Hooks violation (the same reason utils/longPress.ts is not a hook).
  // What it hands back is a plain attribute spread, so it can be applied
  // to a value that is already inside a laid-out row without wrapping it.
  const copy = useCopyFloat(tr)
  const renderMetaPill = useCallback((item: { className?: string; color?: string; key: string; label?: unknown } | null) => {
    if (!item?.label) return null
    const label = String(item.label)
    const color = item.color || DEFAULT_META_PILL_COLOR
    // A code is the one identifier that must be readable on one line. Keep
    // the secondary brand/category tags compact so barcode values get the
    // space first, instead of wrapping or losing their final digits.
    const fullDetailKeys = new Set(['branch', 'branches', 'sku', 'supplier'])
    // The category column wraps between words; it is never cut inside one.
    const widthClass = item.key === 'category'
      ? 'inline-block max-w-full whitespace-normal [overflow-wrap:normal] [word-break:normal]'
      : item.key === 'barcode'
      ? 'shrink-0 whitespace-nowrap'
      : fullDetailKeys.has(item.key)
        ? 'max-w-full whitespace-normal break-words'
        : 'max-w-[5rem] detail-scroll-text'
    if (item.color) {
      return (
        <span
          key={item.key}
          {...getKhmerTextProps(label, `${widthClass} rounded px-1.5 py-0.5 text-[10px] font-semibold`)}
          style={{ background: color, color: getContrastingTextColor(color) }}
          title={label}
        >
          {label}
        </span>
      )
    }
    return (
      <span
        key={item.key}
        {...getKhmerTextProps(label, `${widthClass} rounded px-1.5 py-0.5 text-[10px] font-semibold ${item.className || 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-300'}`)}
        title={label}
      >
        {label}
      </span>
    )
  }, [])
  // Both of these used to be plain functions redeclared on every render of
  // this whole (5000+ line) component -- and both were already listed in
  // renderDesktopProductRow/renderMobileProductCard's own useCallback deps
  // below, so a fresh renderUnitChip/openLightbox identity forced BOTH row
  // renderers to rebuild every render regardless of anything else, silently
  // defeating any row-level memoization. useCallback with real deps is what
  // makes the ProductDesktopRow/ProductMobileCard memo boundaries below
  // actually hold.
  const renderUnitChip = useCallback((unitName: string | undefined) => {
    if (!unitName) return null
    const color = unitMap[unitName]?.color
    if (!color) return <EntityLink page="products" anchor="hub:products:products" focus={{ unit: unitName }} navigate={navigateTo} title={tr('open_unit_products', 'Open products using this unit', 'បើកផលិតផលដែលប្រើឯកតានេះ')} className="ml-1 text-inherit no-underline hover:text-inherit"><span {...getKhmerTextProps(unitName, 'shrink-0 whitespace-nowrap text-xs font-normal text-gray-400')}>{unitName}</span></EntityLink>
    return (
      <EntityLink page="products" anchor="hub:products:products" focus={{ unit: unitName }} navigate={navigateTo} title={tr('open_unit_products', 'Open products using this unit', 'បើកផលិតផលដែលប្រើឯកតានេះ')} className="ml-1 text-inherit no-underline hover:text-inherit">
        <span {...getKhmerTextProps(unitName, 'inline-flex shrink-0 whitespace-nowrap rounded px-2 py-0.5 text-[10px] font-semibold')} style={{ background: color, color: getContrastingTextColor(color) }}>{unitName}</span>
      </EntityLink>
    )
  }, [navigateTo, tr, unitMap])

  const openLightbox = useCallback((gallery: unknown, startIndex = 0, title = '') => {
    const nextLightbox = buildProductLightboxState(gallery, startIndex, title)
    if (nextLightbox) setLightbox(nextLightbox)
  }, [])

  const getBranchQty = useCallback((product: Record<string, unknown>, branchId: unknown) => getProductBranchQuantity(product, branchId), [])
  const parentProductIds = useMemo(() => buildParentProductIdSet(products), [products])

  // Search: comma-separated terms. Mode AND = all terms must match. Mode OR = any term matches.
  // Spaces within a term are treated as part of the search string (no space=AND split).
  // Built from `debouncedSearch` (180ms, same value driving the server
  // fetch below), not raw `search` -- previously this re-filtered the
  // visible list on every keystroke against whatever page was already
  // loaded, so typing made the grid visibly narrow one character at a
  // time before the matching server response replaced it (reported as
  // "search results render incrementally / one by one, should only show
  // once all results are in"). Tying it to the same debounced value the
  // fetch uses means the visible list now updates once, atomically, per
  // settled query -- either from this local re-filter (if the server
  // hasn't responded yet) or from the server payload itself, never both
  // as separate visible steps for the same keystroke.
  const searchTerms = useMemo(() => (searchTooShort ? [] : buildProductSearchTerms(cleanedSearchQuery)), [cleanedSearchQuery, searchTooShort])
  const filtered = useMemo(() => filterProductsForPage(products, {
    brandFilter,
    branchFilter,
    catFilter,
    groupFilter,
    issueFilter,
    parentProductIds,
    searchMode,
    searchTerms: productsRanked ? [] : searchTerms,
    stockFilter: effectiveStockState,
    supplierFilter,
    lowStock: lowStockConfig,
  }), [brandFilter, branchFilter, catFilter, effectiveStockState, groupFilter, issueFilter, lowStockConfig, parentProductIds, products, productsRanked, searchMode, searchTerms, supplierFilter])

  // Name kept as "...Csv" for now (it's an internal identifier, not shown
  // to users -- see productMenuHelpers.ts's menu item labels, none of which
  // say "CSV") to keep this diff small, but the actual output is real
  // .xlsx: downloadXLSX writes barcode-shaped columns as Excel Text cells
  // and Khmer text as native UTF-8, so re-opening the export in Excel and
  // re-importing it never turns barcodes into scientific notation or Khmer
  // into '?' the way a plain CSV round-trip through Excel can. See
  // utils/xlsxExport.ts's header comment for the full explanation.
  // H1+X5 (Part 402): the format comes from ExportFieldsModal's new format
  // row (xlsx default -- the barcode-safe choice). PDF goes through the
  // shared print view; CSV exists for re-import/machine use.
  const exportProductsCsv = useCallback(async (rowsToExport = filtered, filePrefix = 'products', groups?: import('./helpers/productExport.ts').ExportFieldGroup[], branchId?: string, format: 'csv' | 'xlsx' | 'pdf' = 'xlsx') => {
    const { buildProductExportRows } = await import('./helpers/productExport.ts')
    const rows = buildProductExportRows(rowsToExport, { canViewCosts, canViewSupplier: seesSupplier, ...(groups ? { groups } : {}), ...(branchId ? { branchId } : {}) })
    // Business-day stamp, not the raw UTC date -- an export taken between
    // 00:00 and 06:59 Phnom Penh time is still UTC "yesterday", so slicing
    // toISOString() here named the file and print title a day early.
    const filename = `${filePrefix}-${todayStr()}`
    if (format === 'csv') {
      const { downloadCSV } = await import('../../utils/csv.ts')
      downloadCSV(`${filename}.csv`, rows)
      return
    }
    if (format === 'pdf') {
      const { openPrintExport } = await import('../../utils/exportOptions.ts')
      const opened = openPrintExport({
        title: `${filePrefix} — ${todayStr()}`,
        subtitle: `${rows.length} ${t('records') || 'records'}`,
        headers: rows.length ? Object.keys(rows[0]) : [],
        rows,
      })
      if (!opened) notify(t('export_popup_blocked') || 'The print view was blocked -- allow pop-ups for this site and try again.', 'error')
      return
    }
    const { downloadXLSX } = await import('../../utils/xlsxExport.ts')
    downloadXLSX(`${filename}.xlsx`, rows)
  }, [filtered, notify, t])

  const productsById = useMemo(() => buildProductIdMap(products), [products])
  // What a bulk write replaces, for its review's before -> after (FX-ui): the
  // one current value when every selected product shares it, "Mixed" when
  // they differ. null for a cost the operator may edit but not view -- editing
  // (product_cost_edit) does not imply viewing, so the review must not show it.
  const bulkCurrentValue = useCallback((ids: EntityId[], field: string): string | null => {
    if (/^(purchase|cost)_price_/.test(field) && !canViewCosts) return null
    const seen = new Set<string>()
    for (const id of ids) {
      const raw = productsById.get(Number(id))?.[field as keyof ProductRecord]
      seen.add(raw === null || raw === undefined || raw === '' ? '—' : String(raw))
      if (seen.size > 1) return tr('bulk_value_mixed', 'Mixed')
    }
    return seen.size ? [...seen][0] : '—'
  }, [canViewCosts, productsById, tr])

  // Category-first sectioning (decided ask: category header first, A-Z
  // across categories, A-Z within each category, rail jumps by category
  // initial) -- replaces the old name-initial-letter sectioning here and
  // on Inventory.tsx. POS.tsx's own AlphaIndexRail is untouched -- that one
  // was never part of this ask, it stays name-initial.
  // A "Keep both" ruling takes the Duplicate tag, the open state and the scan's one-product treatment off the pair (utils/productTwinDismissals.ts), so the sections
  // are rebuilt when the loaded rulings change.
  const twinDismissals = useTwinDismissals()
  const productSections = useMemo<ProductSectionLike[]>(
    () => {
      const sections = buildProductCategorySections(filtered, {
        productsById,
        sortDirection: productSortDirection,
        uncategorizedLabel: t('uncategorized') || 'Uncategorized',
        // With a term typed or scanned, `filtered` is the server's
        // relevance-ranked page passed through a pure .filter(), so its
        // order IS the ranking (exact barcode, then exact/prefix name,
        // then bm25 -- see cloudflare/src/lib/productSearchQuery.ts).
        // Re-sectioning it category-A-Z threw that away and put the best
        // match wherever the alphabet happened to land it. Browsing with
        // no term keeps the decided category-A-Z layering.
        preserveInputOrder: searchTerms.length > 0,
      })
      // Only when the operator asked for it in the FilterMenu -- see
      // hideZeroStockRows' declaration. By default every row that survived
      // the filters above is reachable here.
      return (hideZeroStockRows ? hideZeroStockGroupedChildRows(sections) : sections) as unknown as ProductSectionLike[]
    },
    [filtered, hideZeroStockRows, productSortDirection, productsById, searchTerms, t, twinDismissals],
  )

  const allVisibleProducts = useMemo<ProductRecord[]>(
    () => productSections.flatMap((section) => section.items),
    [productSections],
  )

  useEffect(() => {
    setProductPage(1)
  }, [brandFilter, branchFilter, catFilter, groupFilter, hideZeroStockRows, initialFilter, issueFilter, productSortDirection, search, searchMode, stockFilter, supplierFilter])

  const visibleProducts = useMemo<ProductRecord[]>(
    () => allVisibleProducts,
    [allVisibleProducts],
  )

  const visibleIds = useMemo(() => buildVisibleProductIds(visibleProducts), [visibleProducts])
  const visibleIdsSignature = useMemo(() => visibleIds.join(','), [visibleIds])
  // ---------------------------------------------------------------- P3-L6
  // TAGGED stock: units the operator chose to KEEP inside a product group
  // under an English condition tag (broken/damaged/expired/opened/other)
  // instead of destroying them. They live in damaged_stock_lots, never in
  // branch_stock or products.stock_quantity, so they are absent from the
  // product records this page is built from -- and therefore from every
  // group total, summary chip, selection scope, export column and product
  // picker, including POS. That exclusion is structural, not a filter, and
  // this separate read is the ONLY thing on the page that can see them.
  const [taggedLots, setTaggedLots] = useState<TaggedStockRow[]>([])
  const [taggedAction, setTaggedAction] = useState<TaggedStockAction | null>(null)
  // The list read already carries the held stock of the rows it returned (foldedTagged). Only visible rows it did
  // not cover -- pinned just-edited products re-inserted from a snapshot, or a caller refused the fold -- are read
  // from the separate endpoint.
  useEffect(() => {
    const ids = visibleIdsSignature ? visibleIdsSignature.split(',').filter(Boolean) : []
    if (!ids.length) { setTaggedLots([]); return }
    const folded = foldedTagged?.items ?? []
    const uncovered = foldedTagged ? ids.filter((id) => !foldedTagged.ids.has(id)) : ids
    const wanted = new Set(ids)
    const foldedRows = folded.filter((row) => wanted.has(String(row.product_id)))
    if (!uncovered.length || !canViewInventory) { setTaggedLots(foldedRows); return }
    let cancelled = false
    getTaggedLots(uncovered)
      .then((response) => { if (!cancelled) setTaggedLots([...foldedRows, ...(Array.isArray(response?.items) ? response.items : [])]) })
      .catch((error: unknown) => {
        // A failed read must never render as "no held stock" -- that reads
        // as units that were quietly written off. Keep the last known rows
        // and say the read failed.
        //
        // The catch-all used to swallow WHY: every failure -- a 403, a 5xx,
        // a dropped connection -- rendered the exact same toast, so an
        // owner report of "Failed to load tagged stock" carried no signal
        // an operator (or a later session reading the report) could act on.
        // Carry the real status/message the server actually sent.
        if (cancelled) return
        notify(describeTaggedLotsLoadFailure(error, tr), 'error')
      })
    return () => { cancelled = true }
  }, [canViewInventory, foldedTagged, notify, tr, visibleIdsSignature])
  const taggedLotsByProduct = useMemo(() => {
    const map = new Map<string, TaggedStockRow[]>()
    for (const row of taggedLots) {
      const key = String(row.product_id)
      const list = map.get(key)
      if (list) list.push(row)
      else map.set(key, [row])
    }
    return map
  }, [taggedLots])
  const selectedVisibleIds = useMemo(
    () => buildSelectedVisibleIds(selectedIds, visibleIds).map((id) => Number(id)).filter((id) => Number.isFinite(id)),
    [selectedIds, visibleIds],
  )
  const selectedVisibleIdsSet = useMemo(
    () => new Set(selectedVisibleIds),
    [selectedVisibleIds],
  )
  const selectedVisibleCount = selectedVisibleIds.length
  // Selection mode (part 77 ask): no explicit on/off state -- the page is
  // "in select mode" exactly when something is selected. Entering it (via
  // long-press, or checking the header/group select-all box) and leaving
  // it (deselecting everything, including the last remaining checkbox)
  // both fall out of this for free, so there's no separate exit action to
  // keep in sync with the selection itself. Per-row/per-group checkboxes
  // only render while this is true (see renderDesktopProductRow/
  // renderMobileProductCard/ProductsListSurface) -- outside select mode a
  // plain click opens the product detail view instead ("click-to-view").
  const selectionModeActive = selectedIds.size > 0
  const {
    safePageSize: productSafePageSize,
    totalPages: productTotalPages,
    summaryLabel: productSummaryLabel,
  } = useMemo(() => buildProductPaginationState({
    page: productPage,
    total: productTotal,
    pageSize: productPageSize,
    fallbackPageSize: DEFAULT_PAGE_SIZE,
    pending: loading && !loadedOnceRef.current,
    pendingLabel: tr('loading', 'Loading'),
  }), [loading, productPage, productPageSize, productTotal, tr])

  // Self-heal an out-of-range page instead of showing a permanently empty
  // grid. `productPage` is what's actually sent to the server (see the load
  // effect's `page: productPage` above); `productTotalPages` is derived from
  // the *last successful* response. These normally move together because
  // every filter/sort/search change resets productPage to 1 -- but a
  // same-page action that shrinks the total (deleting the last item(s) on
  // the current page via single or bulk delete) does not go through that
  // reset path, since it's a `load(true)` refetch, not a filter change. Left
  // alone, that refetch would ask the server for a page past the new last
  // page, get back zero items, and leave the grid stuck empty even though
  // productSummaryLabel and the pagination pill display a clamped,
  // seemingly-correct "page 2 of 2" underneath it -- content and footer
  // disagreeing. Mirrors the equivalent clampPage effect used in Sales.tsx.
  useEffect(() => {
    if (productPage > productTotalPages) {
      setProductPage(productTotalPages)
    }
  }, [productPage, productTotalPages])

  // tr() does a plain key lookup with no template interpolation (see
  // AppContext.tsx's t()) -- the stored translation for this key is the
  // literal string "{count} selected" / Khmer equivalent, so the {count}
  // placeholder must be substituted by hand same as every other {count}-
  // templated key in this codebase (e.g. SalesImportModal.tsx's
  // rows_ready_count). Without this .replace call the label rendered
  // literally as "{count} selected" to every user, English or Khmer,
  // since both language files do have this key defined -- found while
  // auditing bulk-selection toolbars across pages for this session.
  const productSelectedLabel = tr('products_selected_count', `${selectedVisibleCount} selected`).replace('{count}', String(selectedVisibleCount))
  const productChipLabels = useMemo(() => ({
    info: tr('basic_info_short', 'Info'),
    pricing: tr('pricing_short', 'Price'),
    stock: tr('stock_short', 'Stock'),
    branch: tr('branch_short', 'Branch'),
    out: tr('out_short', 'Out'),
    delete: tr('delete_short', 'Delete'),
  }), [tr])
  const selectedProducts = useMemo(
    () => buildSelectedProducts(visibleProducts, selectedVisibleIdsSet),
    [selectedVisibleIdsSet, visibleProducts],
  )
  const jumpTargetIdsByLetter = useMemo(
    () => buildJumpTargetIdsByLetter(productSections as unknown as Parameters<typeof buildJumpTargetIdsByLetter>[0], collapsedProductSections),
    [collapsedProductSections, productSections],
  )
  const visibleLetters = useMemo(
    () => [...jumpTargetIdsByLetter.keys()].map((key) => String(key)).sort(compareInitialKeys),
    [jumpTargetIdsByLetter],
  )
  const hasSelected = selectedVisibleCount > 0

  useEffect(() => {
    if (!hasSelected) {
      setBulkEditMode(null)
      setBulkEditOpen(false)
    }
  }, [hasSelected])

  useEffect(() => {
    setCollapsedProductSections((current) => {
      const validIds = new Set(productSections.map((section) => section.id))
      const next = new Set([...current].filter((id) => validIds.has(id)))
      return next.size === current.size ? current : next
    })
  }, [productSections])

  useEffect(() => {
    setCollapsedProductGroups((current) => {
      const validIds = new Set(productSections.flatMap((section) => section.groups.map((group) => group.key)))
      const next = new Set([...current].filter((id) => validIds.has(id)))
      let changed = next.size !== current.size
      initializedCollapsedGroupKeysRef.current = new Set(
        [...initializedCollapsedGroupKeysRef.current].filter((id) => validIds.has(id)),
      )

      productSections.forEach((section) => {
        section.groups.forEach((group) => {
          if (initializedCollapsedGroupKeysRef.current.has(group.key)) return
          if (!group?.hasMultipleItems) return
          initializedCollapsedGroupKeysRef.current.add(group.key)
          // A group that holds unmerged duplicates starts OPEN (see startsCollapsedGroup); a variants-only group starts
          // folded. Either way the person's own fold or unfold sticks: each key is initialised once.
          if (!startsCollapsedGroup(group)) return
          next.add(group.key)
          changed = true
        })
      })

      return changed ? next : current
    })
  }, [productSections])

  const toggleSelectionScope = useCallback((ids: EntityId[], checked: boolean) => {
    setSelectedIds((current) => toggleIdSet(current, ids, checked))
  }, [])

  const isSelectionScopeFullySelected = useCallback(
    (ids: EntityId[] = []) => isSelectionScopeFullySelectedHelper(ids, selectedVisibleIdsSet),
    [selectedVisibleIdsSet],
  )

  const isSelectionScopePartiallySelected = useCallback(
    (ids: EntityId[] = []) => isSelectionScopePartiallySelectedHelper(ids, selectedVisibleIdsSet),
    [selectedVisibleIdsSet],
  )
  // Scopes (Selected/Filtered/Full, at most 3) for the single Export panel
  // -- see ExportFieldsModal.tsx and productMenuHelpers.ts's
  // buildProductExportScopes for why this replaced the old flat menu-item
  // list (up to 9 near-duplicate "Export ..." rows in the Manage dropdown).
  const productExportScopes = useMemo(() => buildProductExportScopes({
    brandFilter,
    branchFilter,
    catFilter,
    filtered,
    products,
    selectedProducts,
    stockFilter,
    supplierFilter,
    tr,
  }), [brandFilter, branchFilter, catFilter, filtered, products, selectedProducts, stockFilter, supplierFilter, tr])

  const suppliers = useMemo(
    () => buildProductSupplierOptions(productFilterMeta.suppliers),
    [productFilterMeta.suppliers],
  )

  const activeFilters = countActiveProductFilters({
    brandFilter,
    branchFilter,
    catFilter,
    groupFilter,
    initialFilter,
    issueFilter,
    productSortDirection,
    stockFilter,
    supplierFilter,
    // Counted here rather than inside countActiveProductFilters because that
    // helper also drives the export menu's "filtered results" labelling, and
    // this option changes only which GROUPED ROWS render -- `filtered` (what
    // the export walks) is untouched by it.
  }) + (searchMode === 'OR' ? 1 : 0) + (hideZeroStockRows ? 1 : 0)

  // Everything that can hide a product; the order of the list stays.
  const clearHidingFilters = useCallback(() => {
    setCatFilter(new Set())
    setBrandFilter(new Set())
    setBranchFilter('all')
    setSupplierFilter(new Set())
    setUnitFilter('')
    setStockFilter('all')
    setGroupFilter('all')
    setIssueFilter('all')
    setPromoFilter('all')
    setMergedFilter('all')
    setHideZeroStockRows(false)
  }, [])
  clearFiltersRef.current = clearHidingFilters

  const clearAllFilters = useCallback(() => {
    clearHidingFilters()
    // setInitialFilter('all') removed -- no setter exists anymore, and
    // initialFilter is permanently 'all' already (see its declaration).
    // Name A-Z is the actual default sort for this page (see the initial
    // useState below) -- this previously reset to 'desc' (Newest first)
    // instead, so "clear filters" silently changed the sort order rather
    // than restoring the real default.
    setProductSortDirection('name_asc')
    setSearchMode('AND')
  }, [clearHidingFilters])

  const handleSearchInputChange = useCallback((value: string) => {
    // A fresh search is exactly the "search again" moment
    // pinnedEditedProductsRef's own comment refers to -- once the person
    // is intentionally re-querying, a just-edited product that no longer
    // matches should behave like any other non-matching row again.
    pinnedEditedProductsRef.current.clear()
    setSearch(value)
  }, [])
  const handleTypedSearch = useCallback((value: string) => {
    pendingScanRef.current = null
    handleSearchInputChange(value)
  }, [handleSearchInputChange])
  // The camera and the scanner gun fill the search exactly like typing does
  // (pinned rows released too). A scan never opens or picks a row.
  const { scannedCode, markScanned } = useScannedQuery(search)
  const applyScan = useCallback((code: string) => {
    handleSearchInputChange(code)
    pendingScanRef.current = code
    markScanned(code)
  }, [handleSearchInputChange, markScanned])
  useScannerWedge({
    enabled: isActive,
    searchRef: searchInputRef,
    onScan: (code: string, origin: ScanOrigin) => {
      applyScan(code)
      if (origin === 'field') notify(t('scan_moved_to_search'), 'info')
    },
  })

  // The row whose barcode is exactly the searched one, across every category
  // and name group (two rows sharing it single out nothing).
  const scanHit = useMemo(
    () => findScanHit(
      productSections.flatMap((section) => section.groups.map((group) => ({ section, group }))),
      ({ group }) => group.rows,
      cleanedSearchQuery,
    ),
    [cleanedSearchQuery, productSections],
  )
  const scanHitId = scanHit?.row.id ?? null
  // Name groups open collapsed and a category band can be collapsed, so a scan's
  // row is opened first, then (next effect, once it exists) scrolled into view.
  useEffect(() => {
    const code = pendingScanRef.current
    if (!code || !scanHit || debouncedSearch !== code) return
    pendingScanRef.current = null
    const { section, group } = scanHit.group
    const without = (current: Set<string>, key: string) => {
      if (!current.has(key)) return current
      const next = new Set(current)
      next.delete(key)
      return next
    }
    setCollapsedProductSections((current) => without(current, section.id))
    setCollapsedProductGroups((current) => without(current, group.key))
    setScanRevealCount((count) => count + 1)
  }, [debouncedSearch, scanHit])
  useEffect(() => {
    if (scanRevealCount === 0) return
    // The table and the card list both render the row; only one is displayed.
    const nodes = Array.from(document.querySelectorAll<HTMLElement>('[data-scan-hit="true"]'))
    scrollNodeWithOffset(nodes.find((node) => node.getClientRects().length > 0) ?? null)
  }, [scanRevealCount])

  // The filters clearAllFilters resets. An empty list after a scan is "hidden by the filters" only while one of them is on.
  const hasHidingFilters = catFilter.size > 0 || brandFilter.size > 0 || supplierFilter.size > 0 || unitFilter !== ''
    || branchFilter !== 'all' || stockFilter !== 'all' || groupFilter !== 'all' || issueFilter !== 'all'
    || promoFilter !== 'all' || mergedFilter !== 'all' || hideZeroStockRows
  // An empty list after a scan says why: no product has the barcode, or the filters hide it. The index (not the
  // filtered page) tells those apart; typed text never gets this (scannedCode is null for it). The index
  // generation is a dependency only: catalogHasBarcode reads module state that changes with it.
  const scanMiss = useMemo(() => classifyScanMiss({
    scannedCode,
    answered: !loading && !refreshingProducts && answeredSearchKey === productSearchParamsKey && debouncedSearch === scannedCode,
    listEmpty: visibleProducts.length === 0,
    filtersActive: hasHidingFilters,
    inCatalog: scannedCode && hasHidingFilters ? catalogHasBarcode(scannedCode) : null,
  }), [answeredSearchKey, debouncedSearch, hasHidingFilters, loading, productSearchParamsKey, refreshingProducts, scannedCode, searchIndexGeneration, visibleProducts.length])

  const handleLookupReviewSelection = useCallback((selection: { type?: unknown; value?: unknown }) => {
    const type = String(selection?.type || '').toLowerCase()
    const value = String(selection?.value || '').trim()
    if (!value) return
    clearAllFilters()
    setSearch('')
    setModal(null)
    setProductPage(1)
    if (type === 'brand') {
      setBrandFilter(new Set([value]))
      return
    }
    if (type === 'category') {
      setCatFilter(new Set([value]))
      return
    }
    if (type === 'unit') {
      // Was `setSearch(value)`, relying on 'unit' being in scope for the
      // free-text search box -- broke silently once PRODUCT_SEARCH_COLUMNS
      // (cloudflare/src/lib/searchMatch.ts) was narrowed to name/sku/
      // barcode only. Now uses its own exact-match filter (see unitFilter's
      // declaration comment), the same way the 'brand'/'category' branches
      // above already use brandFilter/catFilter instead of search text.
      setUnitFilter(value)
    }
  }, [clearAllFilters])

  const toggleProductSection = useCallback((sectionId: string) => {
    setCollapsedProductSections((current) => {
      const next = new Set(current)
      if (next.has(sectionId)) next.delete(sectionId)
      else next.add(sectionId)
      return next
    })
  }, [])

  const toggleProductGroup = useCallback((groupKey: string) => {
    setCollapsedProductGroups((current) => {
      const next = new Set(current)
      if (next.has(groupKey)) next.delete(groupKey)
      else next.add(groupKey)
      return next
    })
  }, [])

  const jumpToLetter = useCallback((letter: string) => {
    const targetId = jumpTargetIdsByLetter.get(String(letter || '').toUpperCase())
    if (!targetId) return
    const nodes = Array.from(document.querySelectorAll(`[data-product-jump-id="${targetId}"]`))
    const node = nodes.find((entry) => entry.getClientRects().length > 0) || nodes[0]
    scrollNodeWithOffset(node instanceof HTMLElement ? node : null)
  }, [jumpTargetIdsByLetter])

  const getGroupSummaryParts = useCallback((group: ProductGroupLike, { includeCount = true }: { includeCount?: boolean } = {}) => {
    return buildProductGroupSummaryParts(group, { includeCount, t: (key: string) => t(key) || key, fmtUSD })
  }, [fmtUSD, t])

  const snapshotProductsByIds = useCallback((ids: EntityId[] = []): ProductRecord[] => (
    products
      .filter((product) => ids.includes(Number(product?.id || 0)))
      .map((product) => JSON.parse(JSON.stringify(product)) as ProductRecord)
  ), [products])

  const buildProductWritePayload = useCallback(async (snapshot: ProductRecord = {}) => (
    (await loadProductWriteHelpers()).buildProductWritePayload(snapshot, { id: user?.id, name: user?.name })
  ), [user?.id, user?.name])

  // F2 / RV-1 (5 Oct 2026): Undo/Redo here restores product FIELDS only. The
  // old path also posted an /adjust "correction" of snapshot minus current per
  // branch, writing an old stock figure over every sale, receipt and transfer
  // since the snapshot. Stock is reversed only from its own ledgered record.
  const restoreProductSnapshots = useCallback(async (targets: ProductRecord[], written: ProductRecord[], only?: (productId: number) => string[] | undefined) => {
    if (!targets.length) return
    const { restoreProductSnapshotFields, buildProductWritePayload: build } = await loadProductWriteHelpers()
    const { restored, kept } = await restoreProductSnapshotFields(targets, written, {
      // Read before anything is written: a failed read leaves every product and the Undo as they were.
      fetchProductsByIds: (ids) => fetchProductsByIds(ids).catch(() => {
        throw new Error(tr('product_undo_not_read', 'The products could not be read, so nothing was changed. Try again.', 'មិនអាចអានផលិតផលបានទេ ដូច្នេះគ្មានអ្វីត្រូវបានផ្លាស់ប្ដូរ។ សូមព្យាយាមម្ដងទៀត។'))
      }),
      buildPayload: (snapshot) => build(snapshot, { id: user?.id, name: user?.name }),
      // The server writes each field only where the product still holds what the action wrote. restore_prices lets
      // an Undo put back a riel price that has no dollar price.
      updateProduct: (productId, payload) => runProductWriteMutation(() => productApi.updateProduct(productId, { ...payload, restore_prices: true }), 'Restore product'),
    }, only).catch(async (error: unknown) => {
      const { notRestored, restored, kept } = error as { notRestored?: number; restored: number; kept: UndoKept[] }
      if (!notRestored) throw error
      await load(true)
      throw new Error(undoOutcomeText({ restored, kept, notRestored, total: targets.length, error: getErrorMessage(error, tr('failed', 'Failed')) }, tr, bulkFieldLabel))
    })
    await load(true)
    if (kept.length) notify(undoOutcomeText({ restored, kept }, tr, bulkFieldLabel), 'warning')
  }, [bulkFieldLabel, fetchProductsByIds, load, notify, runProductWriteMutation, tr, user?.id, user?.name])

  // The owner's refusal pattern (5 Oct 2026): say WHY Undo is not allowed and
  // WHERE to reverse it instead, with the way there built in. Shown instead of
  // writing anything; the history entry stays as it was.
  const refuseStockUndo = useCallback(async (kind: 'out_of_stock' | 'branch_move' | 'removed_with_stock') => {
    if (kind === 'removed_with_stock') {
      // The way back is "Remove product" in the History menu the user is in,
      // which restores the product with its real stock; no other page to open.
      notify(`${tr('product_undo_refused_removed_with_stock', 'This product was removed with stock on hand. Restoring it here would bring back an old stock figure, so nothing was changed.', 'ផលិតផលនេះត្រូវបានដកចេញ ខណៈមានស្តុកនៅសល់។ ការស្ដារនៅទីនេះនឹងនាំតួលេខស្តុកចាស់មកវិញ ដូច្នេះគ្មានអ្វីត្រូវបានផ្លាស់ប្ដូរទេ។')} ${tr('product_undo_where_remove_history', 'Undo "Remove product" in History.', 'ត្រឡប់ "ដកផលិតផល" វិញក្នុង ប្រវត្តិ។')}`, 'warning')
      return
    }
    const outOfStock = kind === 'out_of_stock'
    const why = outOfStock
      ? tr('product_undo_refused_stock_removed', 'This action removed stock. Undo here would put back an old stock figure over newer sales and receipts, so nothing was changed.', 'សកម្មភាពនេះបានដកស្តុកចេញ។ ការត្រឡប់វិញនៅទីនេះនឹងដាក់តួលេខស្តុកចាស់មកវិញ ពីលើការលក់ និងការទទួលថ្មីៗ ដូច្នេះគ្មានអ្វីត្រូវបានផ្លាស់ប្ដូរទេ។')
      : tr('product_undo_refused_stock_moved', 'This action moved stock between branches. Undo here would put back an old stock figure over newer sales and receipts, so nothing was changed.', 'សកម្មភាពនេះបានផ្ទេរស្តុករវាងសាខា។ ការត្រឡប់វិញនៅទីនេះនឹងដាក់តួលេខស្តុកចាស់មកវិញ ពីលើការលក់ និងការទទួលថ្មីៗ ដូច្នេះគ្មានអ្វីត្រូវបានផ្លាស់ប្ដូរទេ។')
    const where = outOfStock
      ? tr('product_undo_where_stock_changes', 'Revert each removal from Stock Changes.', 'ត្រឡប់ការដកនីមួយៗវិញពី ការផ្លាស់ប្តូរស្តុក។')
      : tr('product_undo_where_branch_history', 'Undo the stock transfer from Branches → History.', 'ត្រឡប់ការផ្ទេរស្តុកវិញពី សាខា → ប្រវត្តិ។')
    const canOpen = outOfStock ? productSectionIds.includes('stock_changes') : can('branches', 'transfer')
    if (!canOpen) {
      notify(`${why} ${where}`, 'warning')
      return
    }
    const go = await askToConfirm({
      title: tr('product_undo_refused_title', "Can't undo", 'មិនអាចត្រឡប់វិញបានទេ'),
      message: why,
      items: [{ label: tr('product_undo_where_label', 'Where', 'ទីកន្លែង'), value: where }],
      confirmLabel: `${outOfStock ? tr('stock_change_ledger', 'Stock Changes') : tr('branches', 'Branches')} →`,
      cancelLabel: tr('back', 'Back'),
    })
    if (!go) return
    if (outOfStock) setActiveProductSection('stock_changes')
    else navigateTo('branches')
  }, [askToConfirm, can, navigateTo, notify, productSectionIds, setActiveProductSection, tr])

  const restoreDeletedProducts = useCallback(async (snapshots: ProductRecord[] = []): Promise<RestoredProductEntry[]> => {
    if (!snapshots.length) return []
    const {
      buildDeletedProductIdSet,
      getDefaultProductRestoreBranchId,
      getPreferredProductRestoreBranchId,
      resolveRestoredProductParentId,
    } = await loadProductWriteHelpers()
    // F2: never writes stock. A snapshot that held stock never reaches here --
    // its history entry is pushed with undoRefused/redoRefused (E2).
    const defaultBranchId = getDefaultProductRestoreBranchId(branches)
    const restored: RestoredProductEntry[] = []
    const orderedSnapshots = orderProductRestoreSnapshots(snapshots)
    const restoredIdMap = new Map<number, number>()
    const deletedIdSet = buildDeletedProductIdSet(orderedSnapshots)
    for (const snapshot of orderedSnapshots) {
      const preferredBranchId = getPreferredProductRestoreBranchId(snapshot, defaultBranchId)
      const resolvedParentId = resolveRestoredProductParentId(snapshot, deletedIdSet, restoredIdMap)
      const restoredPayload = await buildProductWritePayload({
        ...snapshot,
        parent_id: resolvedParentId || null,
      })
      const createPayload = {
        ...restoredPayload,
        client_request_id: createProductHistoryRequestId('product_restore'),
        branch_id: preferredBranchId || defaultBranchId || '',
        stock_quantity: 0,
      }
      const result = await runProductWriteMutation(() => productApi.createProduct(createPayload), 'Restore deleted product')
      const restoredId = Number(result?.id || result?.data?.id || 0)
      if (!restoredId) throw new Error(result?.error || 'Failed to restore deleted product')
      const snapshotId = Number(snapshot?.id || 0)
      if (snapshotId > 0) restoredIdMap.set(snapshotId, restoredId)
      restored.push({ snapshot, restoredId })
    }
    await load(true)
    return restored
  }, [branches, buildProductWritePayload, load, runProductWriteMutation])

  const pushCreatedProductHistory = useCallback((snapshot: ProductRecord, label = '') => {
    const baseSnapshot = cloneHistorySnapshot(snapshot)
    let activeCreatedProductId = Number(baseSnapshot?.id || 0)
    if (!activeCreatedProductId) return false
    // The removal Undo made. Redo restores that very record: a copy rebuilt here lacks what this person may not see.
    let removal: { historyId: number; generation: number; pending: boolean } = { historyId: 0, generation: 0, pending: false }
    // A product that holds stock cannot be removed: Undo is shown, and says why.
    const holdsStock = snapshotHoldsStock(baseSnapshot)
    actionHistory.pushAction({
      label: label || `Add product ${baseSnapshot?.name || ''}`.trim(),
      undoRefused: holdsStock,
      undo: async () => {
        if (holdsStock) throw new Error(tr('product_created_with_stock', 'This product was created with stock, so Undo does not remove it. Use "Remove product" on it.'))
        const reason = tr('product_create_undo_reason', 'Undo new product')
        const result = await runProductDeleteMutation(() => productApi.deleteProduct(activeCreatedProductId, reason), 'Undo product creation')
        if (result?.success === false) throw new Error(result.error || 'Failed to undo product creation')
        removal = { historyId: Number(result?.action_history_id || 0), generation: Number(result?.generation || 0), pending: result?.pending === true }
        if (removal.pending) notify(tr('reason_submitted_for_review', 'Submitted for review -- changes will appear once approved.'))
        await load(true)
      },
      redo: async () => {
        if (removal.pending) throw new Error(tr('product_redo_waiting_review', 'This removal went to review. Once approved, undo "Remove product" in History.'))
        if (removal.historyId) {
          const result = await productApi.undoRemoval(removal.historyId, removal.generation)
          if (result?.success === false) throw new Error(result.error || 'Failed to restore the product')
          await load(true)
          return
        }
        const restored = await restoreDeletedProducts([baseSnapshot])
        activeCreatedProductId = Number(restored[0]?.restoredId || activeCreatedProductId)
      },
    })
    return true
  }, [actionHistory, load, notify, restoreDeletedProducts, runProductDeleteMutation, tr])

  const handleVariantDone = useCallback(async (payload: { createdProductId?: EntityId; snapshot?: ProductRecord } = {}) => {
    setVariantModal(null)
    const createdProductId = Number(payload?.createdProductId || 0)
    const latestProducts = await fetchProductsByIds([createdProductId])
    const latestProductsById = buildProductIdMap(latestProducts || [])
    const latestVariantSnapshot = cloneHistorySnapshot(
      latestProductsById.get(createdProductId)
      || { ...(payload?.snapshot || {}), id: createdProductId },
    )
    if (latestVariantSnapshot?.id) {
      pushCreatedProductHistory(latestVariantSnapshot, `Add variant ${latestVariantSnapshot.name || ''}`.trim())
    }
    await load(true)
  }, [fetchProductsByIds, load, pushCreatedProductHistory])

  // The scan-miss Create: a new product whose barcode is the scanned one. The form keeps its own draft per code and
  // has no minimize here: the minimized-work chip reopens only the standalone Add form, so it could not return this one.
  const openCreateFromScan = useCallback((code: string) => {
    setSelected(null)
    setFormInitialTab('basic')
    setScanCreateBarcode(code)
    setModal('form')
  }, [setModal])

  const openProductFormTab = useCallback((product: ProductRecord, tab: ProductFormTab = 'basic') => {
    setSelected(product)
    setFormInitialTab(tab)
    setModal('form')
  }, [])

  // One transfer per source branch: answers what moved and what did not, by branch.
  const moveProductsToBranch = useCallback(async (productIds: EntityId[] = [], branchId: unknown, reason = 'Bulk branch change') => {
    const numericBranchId = Number(branchId || 0)
    if (!productIds.length || !Number.isFinite(numericBranchId) || numericBranchId <= 0) {
      return { done: 0, failedIds: [] as number[], skippedIds: [] as number[], groups: [] as Array<{ fromBranchId: number; moved: number; left: number; error: string }> }
    }
    const { buildProductBranchMovePlan, stockWriteRefusalText } = await loadProductWriteHelpers()

    const latestProducts = await fetchProductsByIds(productIds)
    const latestMap = new Map((latestProducts || []).map((product) => [Number(product?.id || 0), product]))
    const skippedIds: number[] = []
    const failedIds: number[] = []
    // One transfer per source branch: each moves whole or not at all, and has one History entry with the exact dates.
    const bySource = new Map<number, Array<{ productId: number; quantity: number }>>()
    let done = 0
    for (const productId of productIds.map(Number)) {
      const product = latestMap.get(productId)
      const movePlan = product ? buildProductBranchMovePlan(product, numericBranchId) : null
      if (!product) failedIds.push(productId)
      // No stock anywhere: there is nothing to move (the Worker refuses a zero-quantity add).
      else if (movePlan?.action === 'initialize') skippedIds.push(productId)
      else if (movePlan?.action === 'transfer') {
        const items = bySource.get(movePlan.fromBranchId) || []
        items.push({ productId, quantity: movePlan.quantity })
        bySource.set(movePlan.fromBranchId, items)
      } else done += 1
    }

    const groups: Array<{ fromBranchId: number; moved: number; left: number; error: string }> = []
    let answered = true
    for (const [fromBranchId, all] of bySource) {
      let moved = 0
      let refusal = ''
      // The server takes 200 products at a time.
      for (let at = 0; at < all.length && !refusal; at += 200) {
        const items = all.slice(at, at + 200)
        const body = { fromBranchId, toBranchId: numericBranchId, reason, items }
        // The id is kept until the server answers for certain, so a repeat after a lost answer is the same transfer.
        const key = JSON.stringify(body)
        const id = pendingMovesRef.current.get(key) || createClientRequestId('transfer-bulk')
        pendingMovesRef.current.set(key, id)
        try {
          await runProductStockMutation(() => productApi.transferStockBulk({ ...body, client_request_id: id }), 'Move product branch stock')
          pendingMovesRef.current.delete(key)
          moved += items.length
        } catch (error) {
          const failure = error as { status?: number; code?: string }
          const status = Number(failure?.status) || 0
          if (status >= 400 && status < 500 && failure.code !== 'stock_request_in_flight') pendingMovesRef.current.delete(key)
          else {
            answered = false
            pendingMovesRef.current.set(key, id)
          }
          refusal = stockWriteRefusalText(error, tr)
        }
      }
      done += moved
      failedIds.push(...all.slice(moved).map((item) => item.productId))
      groups.push({ fromBranchId, moved, left: all.length - moved, error: refusal })
    }

    // No reload after an unknown outcome: it would drop the id a repeat needs.
    if (answered) await load(true)
    return { done, failedIds, skippedIds, groups }
  }, [fetchProductsByIds, load, runProductStockMutation, tr])

  const runBulkProductUpdates = useCallback(async (updates: Record<string, unknown>) => {
    if (!selectedVisibleIds.length || bulkActionBusy) return
    const {
      canonicalProductBulkUpdates,
      buildProductBulkUpdatePayload,
      withSeen,
      withUpdates,
    } = await loadProductWriteHelpers()
    const nextUpdates =canonicalProductBulkUpdates(omitUnauthorizedCatalogCosts(updates, user))
    if (!Object.keys(nextUpdates).length) {
      notify('No changes specified', 'warning')
      return
    }
    if (!(await askToConfirm({
      title: tr('bulk_edit', 'Bulk Edit'),
      items: [
        { label: tr('products', 'Products'), value: selectedVisibleCount },
        ...Object.entries(nextUpdates).map(([field, value]) => {
          const before = bulkCurrentValue(selectedVisibleIds, field)
          const after = value === null || value === '' ? '—' : String(value)
          return { label: bulkFieldLabel(field), value: before === null ? `→ ${after}` : `${before} → ${after}` }
        }),
      ],
      confirmLabel: tr('save', 'Save'),
    }))) return
    const snapshots = snapshotProductsByIds(selectedVisibleIds)
    setBulkActionBusy(true)
    let done = 0
    let failed = 0
    try {
      const updateRun = await runConcurrentTasks<EntityId, number>(selectedVisibleIds, async (id: EntityId) => {
        const current = productsById.get(Number(id))
        const result = await runProductWriteMutation(
          () => productApi.updateProduct(
            id,
            withSeen(buildProductBulkUpdatePayload(nextUpdates, current, { id: user?.id, name: user?.name }), current),
          ),
          'Bulk update product',
        )
        if (result?.success === false) throw new Error(result.error || 'Failed to update product')
        return Number(id)
      })
      const { done: completedCount, failed: failedCount, failedIds } = summarizeProductRun(updateRun)
      done = completedCount
      failed = failedCount
      setSelectedIds(new Set(failedIds))
      setBulkEditMode(null)
      setBulkEditForm({})
      // Same "stays visible until I search again" pinning handleSaveWithGallery
      // does for a single-row edit (see pinnedEditedProductsRef's own comment) --
      // a bulk edit that moves a product out of the active filters (e.g. bulk
      // category change while filtered to the old category) shouldn't make the
      // row vanish out from under a person mid-review. Only pin ids that
      // actually succeeded; a failed id keeps whatever's already in the list.
      const restoredSnapshotsForPin = snapshots.filter((snapshot) => !failedIds.includes(Number(snapshot?.id || 0)))
      for (const snapshot of restoredSnapshotsForPin) {
        if (!snapshot?.id) continue
        pinnedEditedProductsRef.current.set(Number(snapshot.id), { ...snapshot, ...nextUpdates } as ProductRecord)
      }
      await load(true)
      const restoredSnapshots = snapshots.filter((snapshot) => !failedIds.includes(Number(snapshot?.id || 0)))
      if (done > 0 && restoredSnapshots.length) {
        const undoBlocked = undoNeedsHiddenValueIn(restoredSnapshots, nextUpdates)
        actionHistory.pushAction({
          label: `Update ${done} product${done === 1 ? '' : 's'}`,
          undoRefused: undoBlocked,
          undo: undoBlocked ? () => { throw new Error(tr('contact_undo_phone_hidden', UNDO_HIDDEN_VALUE_FALLBACK)) } : () => restoreProductSnapshots(restoredSnapshots, restoredSnapshots.map((snapshot) => withUpdates(snapshot, nextUpdates)), () => Object.keys(nextUpdates)),
          redo: () => restoreProductSnapshots(restoredSnapshots.map((snapshot) => withUpdates(snapshot, nextUpdates)), restoredSnapshots, () => Object.keys(nextUpdates)),
        })
      }
      notify(
        failed
          ? `Updated ${done} products, ${failed} failed`
          : `Updated ${done} products`,
        failed ? 'warning' : 'success',
      )
    } finally {
      setBulkActionBusy(false)
    }
  }, [actionHistory, askToConfirm, bulkActionBusy, bulkCurrentValue, bulkFieldLabel, load, notify, productsById, restoreProductSnapshots, runProductWriteMutation, selectedVisibleCount, selectedVisibleIds, snapshotProductsByIds, tr, user?.id, user?.name])

  // Relative price change ("add $1 to all of these"), as opposed to
  // runBulkProductUpdates above which writes the SAME value to every
  // selected row. Each product's new price depends on its own current one,
  // so the payload differs per row and this cannot reuse that function.
  //
  // The count in the confirmation is the number of products that will
  // ACTUALLY change, not the number selected -- the two differ whenever
  // "skip products priced 0" is on, or a decrease leaves a price already at
  // 0 untouched, and confirming "update 40 products" before changing 12
  // would be a lie.
  // P3: whole-catalog scope. Same direction/amount/field pickers as the
  // selection flow above it, but the WORK runs server-side (set-based
  // UPDATEs) with a preview count fetched first so the confirm can say the
  // real number -- and it says plainly that this scope has no undo.
  const runBulkPriceAdjustAllProducts = useCallback(async (recovery?: CatalogPriceAttempt) => {
    if (bulkActionBusy || catalogPriceInFlightRef.current) return
    const amount = Number(recovery?.payload.amount ?? bulkEditForm.adjust_amount)
    if (!Number.isFinite(amount) || amount <= 0) {
      notify(tr('bulk_price_amount_required', 'Enter a positive amount first'), 'warning')
      return
    }
    const currency = recovery ? (recovery.payload.fields[0]?.endsWith('_khr') ? 'khr' : 'usd') : bulkEditForm.adjust_currency === 'khr' ? 'khr' : 'usd'
    const fields: string[] = []
    if (bulkEditForm.adjust_selling !== false) fields.push(`selling_price_${currency}`)
    // Was `special_price_${currency}`: re-pointed at wholesale by the
    // 2026-09-04 ruling, which deleted the "VIP" tier those columns backed.
    if (bulkEditForm.adjust_wholesale) fields.push(`wholesale_price_${currency}`)
    if (canEditCosts && canViewCosts && bulkEditForm.adjust_cost) fields.push(`cost_price_${currency}`)
    if (recovery) fields.splice(0, fields.length, ...recovery.payload.fields)
    if (!fields.length) {
      notify(tr('bulk_price_no_change', 'Nothing to change with those settings'), 'warning')
      return
    }
    const direction = recovery?.payload.direction ?? (bulkEditForm.adjust_direction === 'decrease' ? 'decrease' as const : 'increase' as const)
    const payload = { direction, amount, fields, skip_zero: recovery?.payload.skip_zero ?? !!bulkEditForm.adjust_skip_zero }
    const scope = captureActorReadScope('products')
    catalogPriceInFlightRef.current = true
    setBulkActionBusy(true)
    try {
      const pending = readCatalogPriceAttempt(payload)
      if (recovery && pending?.payload.client_request_id !== recovery.payload.client_request_id) {
        throw Object.assign(new Error('This saved adjustment is unavailable for the current account or server. No adjustment was sent.'), { code: 'bulk_price_recovery_unavailable' })
      }
      const { bulkPriceAdjustAllProducts } = await import('../../api/productWriteTransport.ts')
      assertActorReadScope(scope, false)
      // An uncertain apply keeps its exact request and original review count. A fresh preview could hide a committed decrease.
      const preview = pending ? null : await bulkPriceAdjustAllProducts({ ...payload, preview: true })
      const count = pending?.count ?? (Number(preview?.count) || 0)
      // Products with no dollar price are left out of a riel change (the server counts them).
      const leftOut = Number(preview?.skipped) || 0
      assertActorReadScope(scope, false)
      if (count === 0) {
        notify(tr('bulk_price_no_change', 'Nothing to change with those settings'), 'warning')
        return
      }
      const verb = direction === 'decrease' ? tr('bulk_price_decrease', 'Decrease') : tr('bulk_price_increase', 'Increase')
      const warning = pending ? tr('bulk_price_pending_recovery', 'This saved adjustment may already have completed. Recover the original request without applying it again.') : tr('bulk_price_all_confirm', 'This runs on the WHOLE catalog and cannot be undone.')
      if (!(await askToConfirm({
        title: tr('bulk_price_confirm_title', 'Adjust prices?'),
        message: warning,
        items: [
          { label: tr('products', 'Products'), value: count },
          { label: tr('bulk_price_change', 'Change'), value: `${verb} ${currency === 'khr' ? `${amount.toLocaleString('en-US')}${khrSymbol}` : `${usdSymbol}${amount.toLocaleString('en-US')}`}` },
          { label: tr('bulk_price_fields', 'Prices'), value: fields.map(bulkFieldLabel).join(', ') },
          ...(leftOut ? [{ label: tr('bulk_price_skipped_no_usd', 'Left out: no dollar price'), value: leftOut }] : []),
        ],
        confirmLabel: verb,
        danger: true,
      }))) return
      assertActorReadScope(scope, false)
      const prepared = prepareCatalogPriceAttempt(payload, count)
      setCatalogPricePending(listCatalogPriceAttempts())
      const request = prepared.attempt.payload
      const result = await bulkPriceAdjustAllProducts(request as typeof payload & { client_request_id: string })
      assertActorReadScope(scope, false)
      if (result?.success !== true || result?.error) throw new Error(String(result?.error || 'Bulk adjustment failed'))
      settleCatalogPriceAttempt(prepared.attempt, prepared.saved)
      setCatalogPricePending(listCatalogPriceAttempts())
      notify(`${tr('bulk_price_all_done', 'Adjusted prices across the catalog')}: ${Number(result?.changed ?? count)}`)
      await load(true)
    } catch (error) {
      const code = String((error as { code?: string })?.code || '')
      notify(['bulk_price_request_not_saved', 'bulk_price_recovery_unavailable'].includes(code) ? tr(code, getErrorMessage(error, 'Bulk adjustment failed')) : getErrorMessage(error, 'Bulk adjustment failed'), 'error')
    } finally {
      catalogPriceInFlightRef.current = false
      setBulkActionBusy(false)
    }
  }, [askToConfirm, bulkActionBusy, bulkEditForm, bulkFieldLabel, canEditCosts, canViewCosts, khrSymbol, notify, tr, load, usdSymbol])

  const runBulkProductPriceAdjustment = useCallback(async () => {
    if (!selectedVisibleIds.length || bulkActionBusy) return
    const {
      buildProductBulkPriceAdjustments,
      countPricesCutToZero,
      canonicalProductBulkUpdates,
      buildProductBulkUpdatePayload,
      withSeen,
      withUpdates,
    } = await loadProductWriteHelpers()

    const fields: string[] = []
    if (bulkEditForm.adjust_selling !== false) {
      fields.push(bulkEditForm.adjust_currency === 'khr' ? 'selling_price_khr' : 'selling_price_usd')
    }
    // Re-pointed from special_price_* to wholesale_price_* (2026-09-04 ruling)
    // -- same as the catalog-wide adjuster above.
    if (bulkEditForm.adjust_wholesale) {
      fields.push(bulkEditForm.adjust_currency === 'khr' ? 'wholesale_price_khr' : 'wholesale_price_usd')
    }
    if (canEditCosts && canViewCosts && bulkEditForm.adjust_cost) {
      fields.push(bulkEditForm.adjust_currency === 'khr' ? 'purchase_price_khr' : 'purchase_price_usd')
    }

    const selected = selectedVisibleIds
      .map((id) => productsById.get(Number(id)))
      .filter(Boolean) as ProductRecord[]

    const adjustment = {
      direction: bulkEditForm.adjust_direction === 'decrease' ? 'decrease' as const : 'increase' as const,
      amount: bulkEditForm.adjust_amount,
      fields: fields as never,
      skipZeroPriced: !!bulkEditForm.adjust_skip_zero,
    }
    const cutToZero = countPricesCutToZero(selected, adjustment)
    if (cutToZero) {
      notify(tr('bulk_price_would_zero', '{count} products would get a price of 0. Use a smaller amount.').replace('{count}', String(cutToZero)), 'error')
      return
    }
    const adjustments = buildProductBulkPriceAdjustments(selected, adjustment).map(entry => ({ ...entry, updates: canonicalProductBulkUpdates(entry.updates) }))

    if (!adjustments.length) {
      notify(tr('bulk_price_no_change', 'Nothing to change with those settings'), 'warning')
      return
    }
    const verb = bulkEditForm.adjust_direction === 'decrease'
      ? tr('bulk_price_decrease', 'Decrease')
      : tr('bulk_price_increase', 'Increase')
    // Before -> after for the first few products, so the review shows the
    // real resulting prices, not only a count.
    const samples = adjustments.slice(0, 3).flatMap((entry) => {
      const product = productsById.get(Number(entry.id))
      return Object.entries(entry.updates).map(([field, next]) => ({
        label: `${product?.name || `#${entry.id}`} · ${bulkFieldLabel(field)}`,
        value: `${Number(product?.[field as keyof ProductRecord] ?? 0)} → ${Number(next)}`,
      }))
    })
    if (!(await askToConfirm({
      title: tr('bulk_price_confirm_title', 'Adjust prices?'),
      items: [
        { label: tr('products', 'Products'), value: adjustments.length },
        ...samples,
      ],
      confirmLabel: verb,
    }))) return

    const adjustedIds = adjustments.map((entry) => entry.id)
    const snapshots = snapshotProductsByIds(adjustedIds)
    setBulkActionBusy(true)
    let done = 0
    let failed = 0
    try {
      const updateRun = await runConcurrentTasks<{ id: number; updates: Record<string, unknown> }, number>(
        adjustments,
        async (entry: { id: number; updates: Record<string, unknown> }) => {
          const current = productsById.get(entry.id)
          const result = await runProductWriteMutation(
            () => productApi.updateProduct(
              entry.id,
              withSeen(buildProductBulkUpdatePayload(entry.updates, current, { id: user?.id, name: user?.name }), current),
            ),
            'Bulk price adjustment',
          )
          if (result?.success === false) throw new Error(result.error || 'Failed to update product')
          return entry.id
        },
      )
      const { done: completedCount, failed: failedCount, failedIds } = summarizeProductRun(updateRun)
      done = completedCount
      failed = failedCount
      setSelectedIds(new Set(failedIds))
      setBulkEditMode(null)
      setBulkEditForm({})

      // Same pinning as the sibling bulk update: a price change can move a
      // row out of an active price-based filter, and it shouldn't vanish
      // mid-review.
      const updatesById = new Map(adjustments.map((entry) => [entry.id, entry.updates]))
      for (const snapshot of snapshots) {
        const snapshotId = Number(snapshot?.id || 0)
        if (!snapshotId || failedIds.includes(snapshotId)) continue
        pinnedEditedProductsRef.current.set(snapshotId, { ...snapshot, ...(updatesById.get(snapshotId) || {}) } as ProductRecord)
      }
      await load(true)

      const restoredSnapshots = snapshots.filter((snapshot) => !failedIds.includes(Number(snapshot?.id || 0)))
      if (done > 0 && restoredSnapshots.length) {
        const written = () => restoredSnapshots.map((snapshot) => withUpdates(snapshot, updatesById.get(Number(snapshot?.id || 0)) || {}))
        const sentFields = (id: number) => Object.keys(updatesById.get(id) || {})
        actionHistory.pushAction({
          label: `${verb} prices on ${done} product${done === 1 ? '' : 's'}`,
          undo: () => restoreProductSnapshots(restoredSnapshots, written(), sentFields),
          redo: () => restoreProductSnapshots(written(), restoredSnapshots, sentFields),
        })
      }
      notify(
        failed ? `Updated ${done} products, ${failed} failed` : `Updated ${done} products`,
        failed ? 'warning' : 'success',
      )
    } finally {
      setBulkActionBusy(false)
    }
  }, [actionHistory, askToConfirm, bulkActionBusy, bulkEditForm, bulkFieldLabel, load, notify, productsById, restoreProductSnapshots, runProductWriteMutation, selectedVisibleIds, snapshotProductsByIds, tr, user?.id, user?.name])

  const productFilterSections = useMemo(() => buildProductFilterSections({
    availabilitySection: buildAvailabilityFilterSection({
      t,
      branches,
      stockFilter,
      setStockFilter: (value) => setStockFilter(toggleMultiValue(stockFilter, value)),
      groupFilter,
      setGroupFilter: (value) => setGroupFilter(toggleMultiValue(groupFilter, value)),
      // One branch at a time: it also decides whose stock figures and received dates the rows show.
      branchFilter,
      setBranchFilter,
    }),
    issuesSection: buildIssuesFilterSection({
      t,
      issueFilter,
      setIssueFilter,
    }),
    mergedSection: buildAutoMergedFilterSection({
      t,
      mergedFilter,
      setMergedFilter,
    }),
    promotionsSection: buildPromotionsFilterSection({
      t,
      promoFilter,
      setPromoFilter,
      promotionOptions: promotionRules.map((rule) => ({ id: rule.id, title: rule.title || ('#' + rule.id), rule_type: rule.rule_type })),
    }),
    searchModeSection: buildSearchModeFilterSection({
      t,
      searchMode,
      setSearchMode,
    }),
    branches,
    brandOptions,
    categories: categoryFilterOptions,
    categoryOptions: hierarchicalCategoryOptions,
    filters: {
      brandFilter,
      branchFilter,
      catFilter,
      groupFilter,
      hideZeroStockRows,
      issueFilter,
      productSortDirection,
      stockFilter,
      supplierFilter,
    },
    isOpen: isProductFilterMenuOpen,
    setHideZeroStockRows,
    setBrandFilter,
    setBranchFilter,
    setCatFilter,
    setGroupFilter,
    setProductSortDirection: (value: string) => setProductSortDirection(
      value === 'asc' || value === 'name_asc' || value === 'name_desc' ? value : 'desc',
    ),
    setStockFilter,
    setSupplierFilter,
    suppliers,
    t,
  }), [branches, brandFilter, branchFilter, brandOptions, catFilter, categoryFilterOptions, groupFilter, hideZeroStockRows, hierarchicalCategoryOptions, isProductFilterMenuOpen, issueFilter, mergedFilter, productSortDirection, promoFilter, searchMode, setSearchMode, stockFilter, supplierFilter, suppliers, t])

  // Single shared ctx for both row shapes -- union of the two original
  // useCallback dependency lists (desktop's + mobile's), so it only
  // recomputes when a dependency either row actually used changes. Fixed
  // above to include lowStockConfig (previously closed over without being
  // declared as a dependency of either useCallback -- a latent staleness
  // risk now that the row body only sees it through this memo).
  // Excel-style columns (19 Oct 2026). The role decides what EXISTS (no cost
  // access -> no Cost or Margin column, not even from a saved choice); the
  // per-user, per-device choice decides which of those are shown. Nothing here
  // reaches the request: hiding a column never changes a search, a filter or an include.
  const productColumnDefs = useMemo(() => productColumnsFor({ canViewCosts, canViewSupplier: seesSupplier }), [canViewCosts, seesSupplier])
  const columnPrefs = useColumnPreferences(productColumnsSurfaceKey(user?.id), productColumnDefs)
  const productColumns = useMemo(() => visibleProductColumns(productColumnDefs, columnPrefs.isVisible), [productColumnDefs, columnPrefs.isVisible])
  const productColumnKeys = useMemo(() => productColumns.map((column) => column.key), [productColumns])
  const canEditPrices = canChangeProductPrices(user)
  const canEditSupplier = canChangeProductSupplier(user)
  // The selection toolbar's actions, each behind the grant of the call it makes (they used to be drawn for every role and 403 for most):
  // bulk info and pricing are PUT /api/products/:id (Edit, and price or cost for the pricing panel), stock and out-of-stock are inventory
  // adjustments, the branch move is a branch transfer.
  const bulkEditOptions = [
    { id: 'info', label: productChipLabels.info, allowed: canEditProduct },
    { id: 'pricing', label: productChipLabels.pricing, allowed: canEditProduct && (canEditPrices || canEditCosts) },
    { id: 'stock', label: productChipLabels.stock, allowed: canAdjustInventoryStock },
    { id: 'branch', label: productChipLabels.branch, allowed: canTransferBranchStock },
    { id: 'out', label: productChipLabels.out, allowed: canAdjustInventoryStock, onClick: handleBulkOutOfStock },
  ].filter((option) => option.allowed)
  const soleBranchName = String(soleActiveBranch(branches)?.name || '')
  const chooserColumns = useMemo(() => productChooserColumns(productColumnDefs, t), [productColumnDefs, t])
  const columnChooser = (
    <ColumnChooser
      columns={chooserColumns}
      isVisible={(key) => key === 'image' || key === 'name' || columnPrefs.isVisible(key)}
      toggle={columnPrefs.toggle}
      reset={columnPrefs.reset}
      label={t('columns')}
      resetLabel={t('reset')}
    />
  )

  const productRowCtx = useMemo<ProductRowCtx>(() => ({
    branchFilter, branchNameById, catMap, copy, exchangeRate, fmtKHR, fmtUSD,
    getBranchQty, getBranchSummaryLabel, getBrandColor, getLongPressState,
    isSelectionScopeFullySelected, isSelectionScopePartiallySelected, openLightbox,
    promotionRules, lowStockConfig, renderMetaPill, renderUnitChip, selectionModeActive,
    t, toggleSelectionScope, tr, exactDuplicateIndex, dupResolverBusyKey,
    canMergeDuplicates, handleDuplicateKeepThis, handleDuplicateKeepBoth, navigateTo,
    setDetailProduct,
    openCostFloat: setCostFloatProduct,
    columns: productColumns, canEditPrices, canEditSupplier, soleBranchName, scanHitId,
  }), [scanHitId, productColumns, canEditPrices, canEditSupplier, soleBranchName, branchFilter, branchNameById, catMap, copy, exchangeRate, fmtKHR, fmtUSD, getBranchQty, getBranchSummaryLabel, getBrandColor, getLongPressState, isSelectionScopeFullySelected, isSelectionScopePartiallySelected, openLightbox, promotionRules, lowStockConfig, renderMetaPill, renderUnitChip, selectionModeActive, t, toggleSelectionScope, tr, exactDuplicateIndex, dupResolverBusyKey, canMergeDuplicates, handleDuplicateKeepThis, handleDuplicateKeepBoth, navigateTo, setDetailProduct, setCostFloatProduct])

  const renderDesktopProductRow = useCallback((p: ProductRecord, { indented = false }: { indented?: boolean } = {}) => (
    <ProductDesktopRow key={p.id} product={p} indented={indented} ctx={productRowCtx} />
  ), [productRowCtx])

  const renderMobileProductCard = useCallback((p: ProductRecord, { indented = false }: { indented?: boolean } = {}) => (
    <ProductMobileCard key={p.id} product={p} indented={indented} ctx={productRowCtx} />
  ), [productRowCtx])

  // One unified thumbnail for a whole name-group (see the `indented`
  // branches just above, which omit each row's own image once a group
  // header is showing this instead). Shows the group's lead product's
  // image specifically -- not just whichever row in the group happens to
  // have one uploaded first. Previously this scanned every row in display
  // order and used the first with an image, which meant the header could
  // show a variant's photo instead of the lead product's, and which photo
  // showed up was liable to change just from reordering/adding variants.
  // Uploading is still done from the lead product's own edit form -- this
  // only changes which image the collapsed header reflects.
  // One compact 48px square on every viewport, matching standalone rows.
  // Keeping group and standalone footprints identical prevents either shape
  // from stretching its row/card or shifting the shared title rail.
  const renderGroupThumbnail = useCallback((group: { rows?: ProductRecord[]; leadProduct?: ProductRecord }) => {
    const state = buildGroupThumbnailState(group.rows, group.leadProduct)
    const title = String(group.leadProduct?.name || group.rows?.[0]?.name || '')
    return state.hasImage
      ? <button
          type="button"
          className="block rounded-xl text-left sm:rounded-lg"
          aria-label={`${tr('view_image', 'View image')}: ${title}`}
          onMouseDown={(event) => event.stopPropagation()}
          onMouseUp={(event) => event.stopPropagation()}
          onTouchStart={(event) => event.stopPropagation()}
          onTouchEnd={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); openLightbox(state.gallery, 0, title) }}
        >
          <ProductImg src={state.thumbnail} alt={title} className="h-12 w-12 rounded-xl bg-slate-50 object-contain p-0.5 cursor-zoom-in sm:rounded-lg dark:bg-slate-800" />
        </button>
      : <ProductImagePlaceholder className="h-12 w-12 rounded-xl sm:rounded-lg" compact />
  }, [openLightbox, tr])

  // Group-title three-dot menu: "Add child row" (opens the variant modal,
  // same flow as the detail sheet's own Add Variant button) and "Add
  // image" (opens the lead product's edit form straight to the Basic Info
  // tab, where the image uploader lives). Per the Aug 19 2026 ask. Acts on
  // the group's leadProduct, same product renderGroupThumbnail already
  // draws its image from, so "add image" changes the same photo the group
  // header displays.
  // 11.3: press-and-hold on a group TITLE row to enter select mode with the
  // whole group selected -- the same long-press gesture the product rows
  // already use, which the group header was missing. Keyed in a distinct
  // (negative) id space so a group's hold-state never collides with a
  // product row's. The onClickCapture guard eats the follow-up "ghost"
  // click after a hold so the group does not also toggle expand/collapse:
  // once the hold fires, selectionModeActive flips and these handlers are
  // detached, so end() never resets `fired` and consumeLongPressClick can
  // swallow that one click (same mechanism the rows use).
  const bindGroupHold = useCallback((group: { anchorId?: string | number; ids?: Array<string | number> }): Record<string, unknown> => {
    const state = getLongPressState(-Number(group.anchorId ?? 0))
    const guard = {
      onClickCapture: (event: ReactMouseEvent) => {
        if (consumeLongPressClick(state)) { event.stopPropagation(); event.preventDefault() }
      },
    }
    if (selectionModeActive) return guard
    const handlers = createLongPressHandlers(state, {
      disabled: false,
      onLongPress: () => toggleSelectionScope((group.ids as Array<string | number>) || [], true),
      onClick: () => {},
    })
    return { ...handlers, ...guard }
  }, [getLongPressState, selectionModeActive, toggleSelectionScope])

  const renderGroupActions = useCallback((group: { key: string; leadProduct?: ProductRecord; hiddenZeroStockRowCount?: number }) => {
    const lead = group.leadProduct
    if (!lead) return null
    // "N hidden" -- only when the FilterMenu's "Hide out-of-stock rows"
    // option actually removed rows from THIS group. A shortened group must
    // never look like the whole group; the hint says what went and how to
    // get it back, and lives in a hint rather than inline prose.
    const hiddenRows = Number(group.hiddenZeroStockRowCount || 0)
    const hiddenBadge = hiddenRows > 0 ? (
      <span className="flex shrink-0 items-center gap-0.5 rounded bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
        {`${hiddenRows} ${tr('hidden', 'hidden')}`}
        <InfoHint
          label={tr('hide_out_of_stock_rows', 'Hide rows with no stock')}
          text={`${tr('hidden_out_of_stock_rows_hint', 'Rows in this group with no stock at every branch are hidden. Turn off "Hide rows with no stock" in Filters to see them.')}`}
        />
      </span>
    ) : null
    // The same Add variant grant as the detail's button: this menu used to offer it to every role with no check at all.
    const menuItems = [
      ...(canAddVariant ? [{ label: tr('add_variant', 'Add variant'), icon: <Plus className="h-3.5 w-3.5" />, onClick: () => setVariantModal(lead) }] : []),
      // Add image opens the product form (Edit) and the picture goes in through products:image.
      ...(canEditProduct && canWireImages ? [{ label: tr('add_image', 'Add image'), icon: <ImagePlus className="h-3.5 w-3.5" />, onClick: () => openProductFormTab(lead, 'basic') }] : []),
    ]
    return (
      <>
      {hiddenBadge}
      {menuItems.length ? (
        <PortalMenu
          align="right"
          compact
          triggerWrapperClassName="shrink-0"
          trigger={<button type="button" className="flex h-8 w-8 items-center justify-center rounded-full text-slate-400 hover:bg-white hover:text-slate-600 dark:hover:bg-slate-700 dark:hover:text-slate-200" aria-label={tr('more_actions', 'More actions')}><MoreVertical className="h-4 w-4" /></button>}
          items={menuItems}
        />
      ) : null}
      </>
    )
  }, [canAddVariant, canEditProduct, canWireImages, openProductFormTab, tr])

  // P3-L6. Held rows are keyed off the group's FULL id list (every record of
  // the name group), which is the safe key for held units.
  const groupTaggedRows = useCallback((group: { ids?: Array<string | number> }): TaggedStockRow[] => {
    if (!taggedLotsByProduct.size) return []
    const seen = new Set<string>()
    const rows: TaggedStockRow[] = []
    for (const id of group.ids || []) {
      const key = String(id)
      if (seen.has(key)) continue
      seen.add(key)
      for (const row of taggedLotsByProduct.get(key) || []) rows.push(row)
    }
    return rows
  }, [taggedLotsByProduct])

  const taggedRowKey = (row: TaggedStockRow) => `tagged-${row.product_id}-${row.branch_id ?? 'none'}-${row.condition_tag}`

  const renderGroupTaggedRows = useCallback((group: { ids?: Array<string | number> }) => {
    const rows = groupTaggedRows(group)
    if (!rows.length) return null
    return rows.map((row) => (
      <TaggedStockDesktopRow
        key={taggedRowKey(row)}
        row={row}
        tr={tr}
        canWrite={canAdjustInventoryStock}
        onAction={setTaggedAction}
        selectionModeActive={selectionModeActive}
        columnKeys={productColumnKeys}
      />
    ))
  }, [canAdjustInventoryStock, groupTaggedRows, productColumnKeys, selectionModeActive, tr])

  const renderGroupTaggedCards = useCallback((group: { ids?: Array<string | number> }) => {
    const rows = groupTaggedRows(group)
    if (!rows.length) return null
    return rows.map((row) => (
      <TaggedStockMobileCard
        key={taggedRowKey(row)}
        row={row}
        tr={tr}
        canWrite={canAdjustInventoryStock}
        onAction={setTaggedAction}
      />
    ))
  }, [canAdjustInventoryStock, groupTaggedRows, tr])

  if (loadError && !loading && !products.length && !categories.length && !units.length && !branches.length) return (
    <div className="flex-1 flex flex-col items-center justify-center gap-4 p-8">
      <div className="text-4xl">!</div>
      <p role="alert" className={loadErrorClass(loadError)}>{loadError}</p>
      <button type="button" onClick={() => load(false)} className="btn-primary">{tr('retry', 'Retry', 'ព្យាយាមម្ដងទៀត')}</button>
    </div>
  )

  // Top padding lives on the header row below, NOT on this page-scroll root:
  // a `pt` here would sit ABOVE the sticky search row's `top-0` anchor, so on
  // scroll a list row showed through the strip between the screen edge and the
  // pinned search bar (user, Aug 29: "search did not stick to the very top").
  // With the scroll container flush-topped, the search bar pins to the true
  // top and nothing bleeds above it.
  const productsPager = (
    <PaginationControls
      page={productPage}
      pageSize={productSafePageSize}
      totalItems={productTotal}
      onPageChange={setProductPage}
      onPageSizeChange={(nextValue) => { setProductPageSize(nextValue); setProductPage(1) }}
      pageSizeOptions={PAGE_SIZE_OPTIONS}
      t={t}
      compact
      rangeAsPageSize
      editablePageSizeInput={false}
    />
  )
  return (
    <div className="page-scroll px-3 pb-3 sm:px-6 sm:pb-6">
      {/* ONE read of the open review requests for this page, shared by every
          row's "waiting for review" tag (renders nothing). */}
      <PendingReviewSync active={isActive} />
      {/* Page title + section switcher on the left; Manage / History / Add
          product on the right of the SAME row (Y15/Y16: the header actions
          join the section-chip row instead of getting their own toolbar
          row). Import and Export used to also render as their own buttons
          here (duplicating what Manage's dropdown already offered) and
          History used to sit separately in the search row below -- both
          folded into HeaderActions.tsx. */}
      <div className="mb-3 flex min-w-0 flex-wrap items-center gap-2 pt-3 sm:pt-6">
        {/* No page <h1> here: the section switcher below already labels the
            page ("Products" / "Stock Changes" / "Duplicates"), so a separate
            heading repeating "Products" was redundant on EVERY screen, not just
            phones (user, Aug 31: "product page still use title page in addition
            to the section ... remove that"). */}
        {/* Y15: section switcher (Products | Stock Changes | Stock-in
            Sessions | Duplicates), now the shared hub pill row. Owner choice
            (5 Oct 2026): one row, never two. What does not fit folds into "..."
            (23 Dec 2026; from 1024 px too since 30 Dec). It steps aside in compact "pages" mode, where the home sheet owns
            section switching for every hub page. The list itself comes from
            getHubDestinations('products'), so this row and that sheet can
            never offer different sections. */}
        {layeredSectionNav || productSectionTabs.length <= 1 ? null : (
          <div className="w-full min-w-0 max-w-full sm:w-auto sm:min-w-[20rem] sm:flex-1 lg:min-w-0" data-section-tabs="">
            <ChipRail label={tr('product_sections', 'Product sections')} oneLine className="hub-section-pills chip-rail-tall">
              {productSectionTabs.map((section) => {
                const isActive = activeProductSection === section.id
                return (
                  <div key={section.id} className="flex shrink-0 items-center gap-1">
                  <RailChip selected={isActive} onClick={() => setActiveProductSection(section.id as typeof activeProductSection)}>
                    {tr(section.key, section.label)}
                  </RailChip>
                  {isActive && section.id === 'duplicates' ? <span data-section-title-action-host="products:duplicates" data-section-title-action-location="sections" className="flex shrink-0 items-center" /> : null}
                  </div>
                )
              })}
            </ChipRail>
          </div>
        )}
        <div className="w-full min-w-0 overflow-x-auto pb-1 sm:ml-auto sm:w-auto sm:flex-shrink-0 sm:pb-0">
          {/* Each handler is passed only when this role's tier actually
              permits the action -- HeaderActions drops any control whose
              handler is undefined (see its own comment). `can()` reads
              utils/permissionActions.ts, the same table the admin
              permission editor renders, so what's visible here always
              matches what an admin was shown when granting the tier.
              Previously every one of these buttons rendered
              unconditionally: Import/Merge/Cleanup/lookups all 403'd on
              click for a Review Required user, and Export -- which is
              built client-side and had no server route to check -- simply
              worked, despite the Products permission description stating
              it required Full Access. */}
          <ProductsHeaderActions
            onManageCats={canManageLookups ? ()=>setModal('cats') : undefined}
            onManageBrands={canManageLookups ? ()=>setModal('brands') : undefined}
            onManageUnits={canManageLookups ? ()=>setModal('units') : undefined}
            onManageReasons={canEditStockReasons ? () => setReasonsManagerOpen(true) : undefined}
            onImport={canImportProducts ? ()=>setModal('bulk') : undefined}
            /* Export is context-aware. On the Stock Changes section it runs
               the LEDGER CSV export (folded up out of the section body, user
               Aug 31: "fold into the export ... remove the whole thing"),
               kept ungated exactly as the section's loose button was so no
               role loses it. Everywhere else it opens the product export
               panel, gated by canExportProducts. */
            onExport={
              activeProductSection === 'stock_changes'
                ? (ledgerActions ? () => ledgerActions?.runExport() : undefined)
                : (canExportProducts ? () => {
                    // Default to the richest scope available each time the
                    // panel opens: Selected (if anything's checked) beats
                    // Filtered (if filters are narrowing the list) beats the
                    // plain visible/full list -- same "most likely to be what
                    // was meant" ordering buildProductExportScopes returns.
                    setExportScopeId(productExportScopes[0]?.id || 'visible')
                    setExportFieldsOpen(true)
                  } : undefined)
            }
            /* Products and Stock-in Sessions share this Stock Session opener.
               Stock Changes keeps its ledger-owned Adjust action below. */
            onAdd={(canAddProduct || canAdjustInventoryStock) && activeProductSection !== 'stock_changes' ? () => setStockSession({ mode: 'add' }) : undefined}
            onMergeDuplicates={canMergeDuplicates ? openMergeDuplicatesReview : undefined}
            onZeroQuantityCleanup={canZeroQuantityCleanup ? openZeroQuantityCleanup : undefined}
            onWireImages={canWireImages ? openWireImages : undefined}
            historySlot={historyReady ? (
              <Suspense fallback={<div className="h-9 w-20 shrink-0 sm:w-auto sm:min-w-[6.5rem]" aria-hidden="true" />}>
                {/* Below 310px the English word does not fit, so it is dropped whole; Khmer always fits. */}
                <ActionHistoryBar history={actionHistory} className="shrink-0 sm:min-w-[6.5rem] [&_button>span]:hidden min-[310px]:[&_button>span]:inline [&:lang(km)_button>span]:inline" showLabel t={t} />
              </Suspense>
            ) : (
              <div className="h-9 w-20 shrink-0 sm:w-auto sm:min-w-[6.5rem]" aria-hidden="true" />
            )}
            /* Stock Changes' primary "Adjust" rides the header row (user, Aug 31).
               One button, straight into the session in Add: the float's own
               Add / Remove / Set header switches mode (owner, 30 Sep). */
            primaryActionSlot={
              activeProductSection === 'stock_changes' && ledgerActions?.canAdjust ? (
                <button
                  type="button"
                  className={`${primaryToolbarButtonClassName} min-w-max max-sm:px-2`}
                  onClick={() => ledgerActions?.openFastStockIn('add')}
                  aria-label={tr('adjust', 'Adjust')}
                  title={tr('adjust', 'Adjust')}
                >
                  <Boxes className="h-4 w-4 shrink-0" />
                  <span className="whitespace-nowrap">{tr('adjust', 'Adjust')}</span>
                </button>
              ) : null
            }
            t={t}
          />
        </div>
      </div>

      {/* Y15: everything below is the "products" listing section; the Stock
          Changes ledger renders as its own section (see the switcher above)
          instead of a folded card at the bottom of this same scroll. */}
      {activeProductSection === 'products' && (<>

      {/* Y20: the items-range / per-page / pages controls used to render as
          their own bar here (a whole row above the search). They now fold
          into the select-all row below, as the shared PaginationControls
          compact `rangeAsPageSize` pill -- one line: prev / editable page /
          the "1-20" range chip (which IS the per-page dropdown) / total
          pages / next. The second, compact copy still renders below the list
          (see the PaginationControls after ProductsListSurface). */}

      {/* The "Refreshing products..." state is already surfaced inside the
          list body itself (ProductsListSurface's empty/refreshing state,
          below the sticky header) -- this used to also render a second,
          redundant banner up here above the sticky search bar, so the same
          message showed twice on screen at once. Removed; keep only the
          one inside the list surface. */}

      {/* Y14: ONLY the search + filter row pins to the top of the page's
          scroll container while scrolling. The select-all / bulk-action bar
          used to sit inside this same sticky wrapper and pinned too, wasting
          a whole pinned row of height on large screens; it now sits below in
          normal flow and scrolls away. top-0 (was top-2): the old 0.5rem
          offset left a gap above the pinned row through which a category
          section header showed -- the background now meets the top edge.
          bg-gray-50/dark:bg-gray-900 matches #app-root's background (the
          page-scroll itself is transparent) so list rows scrolling
          underneath don't show through while this is stuck. */}
      <div className="sticky top-0 z-30 -mx-1 bg-gray-50 pb-2 pt-2 dark:bg-gray-900 sm:mx-0">
        {/* Y13: a plain page-level search row (the folding "Search &
            Filters" SectionCard wrapper was removed). SearchInput's own
            `min-w-0 flex-1` default handles narrow-screen shrink; every
            other child here is shrink-0/icon-only. History moved to the
            header row (ProductsHeaderActions' historySlot); the AND/OR
            toggle was removed (Aug 19 2026), so searchMode stays 'AND'. */}
        <div className="flex items-center gap-1.5 px-0.5">
            <SearchInput
              id="products-search"
              name="products_search"
              value={search}
              onChange={handleTypedSearch}
              inputRef={searchInputRef}
              placeholder={t('search_products_placeholder') || `${t('search') || 'Search'} products`}
              title={t('search_comma_tip') || 'Comma separates OR-groups \u00b7 space = AND within a group'}
              inputClassName="text-sm"
            />
            <ScanSearchButton onDetected={applyScan} t={t} />
            {/* AND/OR toggle removed (Aug 19 2026 UI request): matching
                ALL terms is now the only mode -- search always behaves as
                if this were locked to 'AND'. searchMode state/plumbing
                below is left in place (it's threaded through the search
                query builder, filter cache key, and dependency arrays) but
                its setter is never called anymore, so it stays 'AND'
                permanently; ripping the plumbing out entirely would touch
                far more surface for zero behavior change. */}
            {/* History moved up to the header row next to Manage/Add
                product (see ProductsHeaderActions' historySlot) -- it used
                to render here as its own icon-only button, disconnected
                from the other page-level actions and one more control
                competing for room in this already-busy search row. */}
            <FilterMenu
              label={t('filters') || 'Filters'}
              activeCount={activeFilters}
              sections={productFilterSections}
              onClear={clearAllFilters}
              onOpenChange={setIsProductFilterMenuOpen}
              mobileIconOnly
            />
          </div>
      </div>

      {/* Pagination sits BELOW the search row (user, Aug 31: "page back and
          forth, items per page and pages ... below the search bar row", never
          between the date range and the search row). The matching compact
          pager stays at the end of the list. */}
      {searchTooShort ? (
        <p className="mb-2 text-center text-sm text-gray-500" role="status">{t('search_type_one_more')}</p>
      ) : (
      <div className="mb-2 flex justify-center px-0.5">
        <TopPager>{productsPager}</TopPager>
      </div>
      )}

        {bulkDeleteJobStatus && (bulkDeleteJobStatus.status === 'pending' || bulkDeleteJobStatus.status === 'processing') && (
          <div className="bulk-toolbar mb-2 flex items-center gap-3 rounded-2xl border px-3 py-2 text-xs sm:rounded-xl">
            <span className="shrink-0 font-medium text-slate-700 dark:text-slate-100">
              Deleting {bulkDeleteJobStatus.processedCount.toLocaleString()} / {bulkDeleteJobStatus.totalCount.toLocaleString()}
            </span>
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
              <div
                className="h-full rounded-full bg-primary-600 transition-[width]"
                style={{ width: `${bulkDeleteJobStatus.totalCount ? Math.min(100, (bulkDeleteJobStatus.processedCount / bulkDeleteJobStatus.totalCount) * 100) : 0}%` }}
              />
            </div>
            <button
              className="shrink-0 text-slate-500 underline hover:text-slate-700 dark:text-slate-300 dark:hover:text-slate-100"
              onClick={() => productApi.cancelBulkDeleteJob(bulkDeleteJobStatus.id).catch(() => {})}
            >
              Cancel
            </button>
          </div>
        )}

        {/* Y14: select-all + bulk-action bar -- no longer pinned (it used to
            sit inside the sticky wrapper above). It scrolls away in normal
            flow while the search / filter row above stays pinned.
            Card chrome only WHILE selecting -- idle, this row holds nothing
            but the self-bordered pager pill, and boxing that again was the
            double-card look (Aug 30 report). */}
        {/* Bulk bar renders ONLY while selecting -- the pager moved up into
            the Created-date row, so idle this row costs zero height. */}
        <div className={hasSelected ? 'bulk-toolbar mb-2 overflow-hidden rounded-2xl border shadow-sm sm:rounded-xl' : 'hidden'}>
          <div className="px-2 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
                {hasSelected ? (
                  <span className="inline-flex min-w-0 items-center overflow-hidden rounded-2xl border border-slate-200 bg-white/95 px-2.5 py-1.5 text-[11px] font-medium text-slate-700 shadow-sm dark:border-slate-700 dark:bg-slate-900/85 dark:text-slate-100">
                    <span className="detail-scroll-text whitespace-nowrap">{productSelectedLabel}</span>
                  </span>
                ) : null}
                {hasSelected && canBulkDeleteProducts ? (
                  <button
                    type="button"
                    disabled={bulkActionBusy}
                    onClick={handleBulkDelete}
                    className="inline-flex h-8 shrink-0 items-center justify-center whitespace-nowrap rounded-2xl border border-rose-200 bg-white px-2.5 text-[10px] font-semibold text-rose-700 shadow-sm transition-colors hover:border-rose-300 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-rose-900/50 dark:bg-slate-950 dark:text-rose-300 dark:hover:border-rose-800 dark:hover:bg-rose-950/20"
                  >
                    {productChipLabels.delete}
                  </button>
                ) : null}
            </div>
          </div>
          {hasSelected && bulkEditOptions.length ? (
            <div className="border-t border-primary-100/80 px-3 py-2.5 dark:border-primary-900/40">
              <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${bulkEditOptions.length}, minmax(0, 1fr))` }}>
                {bulkEditOptions.map(opt => (
                  <button key={opt.id}
                    disabled={bulkActionBusy || !hasSelected}
                    onClick={() => {
                      if (typeof opt.onClick === 'function') {
                        opt.onClick()
                        return
                      }
                      setBulkEditMode(bulkEditMode === opt.id ? null : opt.id as BulkEditMode); setBulkEditOpen(true); setBulkEditForm({})
                    }}
                    className={`inline-flex h-8 min-w-0 items-center justify-center overflow-hidden rounded-xl border px-2 text-[10px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${bulkEditMode===opt.id ? 'border-slate-950 bg-slate-950 text-white dark:border-white dark:bg-white dark:text-slate-950' : 'border-slate-300 bg-white text-slate-900 hover:border-slate-400 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-950 dark:text-white dark:hover:border-slate-500 dark:hover:bg-slate-900'}`}>
                    <span className="truncate">{opt.label}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>

      {/* Expanded bulk-edit panels -- intentionally OUTSIDE the sticky
          group above: these are full edit forms, not quick-glance controls,
          so they scroll away like any other page content instead of eating
          permanent screen space. Each now gets its own rounded card (was
          previously a border-t continuation of the sticky card above it). */}
      {hasSelected && bulkEditMode === 'info' && (
        <div className="mb-2 rounded-xl border border-primary-200 bg-white px-4 py-3 dark:border-primary-700 dark:bg-zinc-800">
          <p className="text-xs text-gray-500 mb-2">{(() => {
            const [pre, post] = tr('bulk_edit_update_info_for_count', 'Update basic info for {count} products').split('{count}')
            return <>{pre}<strong>{selectedVisibleCount}</strong>{post}</>
          })()}</p>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            <div><label className="text-xs text-gray-500 block mb-1">{tr('category', 'Category')}</label>
              <SuggestionTextInput
                id="bulk-product-category"
                value={String(bulkEditForm.categoryQuery ?? bulkEditForm.category ?? '')}
                onChange={(nextValue, option) => setBulkEditForm(f => ({ ...f, categoryQuery: option?.payload === '' ? '' : nextValue, category: option ? String(option.payload) : '' }))}
                ariaLabel={tr('category', 'Category')}
                className="w-full"
                inputClassName="input min-h-8 w-full rounded-xl py-1 text-xs"
                placeholder={tr('keep_current', 'Keep current')}
                options={[
                  { value: tr('keep_current', 'Keep current'), key: 'keep', payload: '' },
                  ...categories
                    .map(c => String(c.name || '').trim())
                    .filter(Boolean)
                    .map(name => ({ value: name, key: `category:${name}`, payload: name })),
                ]}
              />
            </div>
            <div><label className="text-xs text-gray-500 block mb-1">{tr('unit', 'Unit')}</label>
              <SuggestionTextInput
                id="bulk-product-unit"
                value={String(bulkEditForm.unitQuery ?? bulkEditForm.unit ?? '')}
                onChange={(nextValue, option) => setBulkEditForm(f => ({ ...f, unitQuery: option?.payload === '' ? '' : nextValue, unit: option ? String(option.payload) : '' }))}
                ariaLabel={tr('unit', 'Unit')}
                className="w-full"
                inputClassName="input min-h-8 w-full rounded-xl py-1 text-xs"
                placeholder={tr('keep_current', 'Keep current')}
                options={[
                  { value: tr('keep_current', 'Keep current'), key: 'keep', payload: '' },
                  ...units
                    .map(u => String(u.name || '').trim())
                    .filter(Boolean)
                    .map(name => ({ value: name, key: `unit:${name}`, payload: name })),
                ]}
              />
            </div>
            {/* A changed supplier needs products:supplier (the Employee default has it off); the Worker refuses the whole save otherwise. */}
            {canEditSupplier && seesSupplier ? (
              <div><label className="text-xs text-gray-500 block mb-1">{tr('supplier', 'Supplier')}</label>
                <input className="input text-xs py-1" value={bulkEditForm.supplier||''} onChange={e=>setBulkEditForm(f=>({...f,supplier:e.target.value}))} placeholder={tr('leave_blank_to_keep', 'Leave blank to keep')} />
              </div>
            ) : null}
            <div><label className="text-xs text-gray-500 block mb-1">{t('brand')||'Brand'}</label>
              <input className="input text-xs py-1" value={bulkEditForm.brand||''} onChange={e=>setBulkEditForm(f=>({...f,brand:e.target.value}))} placeholder={tr('leave_blank_to_keep', 'Leave blank to keep')} />
            </div>
            <div className="flex gap-2 items-center mt-1">
              <label className="text-xs text-gray-500">{tr('low_stock_threshold', 'Low Stock Threshold')}</label>
              <input className="input text-xs py-1 w-20" type="number" min="0" value={bulkEditForm.low_stock_threshold??''} onChange={e=>setBulkEditForm(f=>({...f,low_stock_threshold:e.target.value}))} placeholder={tr('keep', 'Keep')} />
            </div>
          </div>
          <button disabled={bulkActionBusy} className="btn-primary mt-3 px-4 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-60" onClick={async () => {
            const { buildProductBulkInfoUpdates } = await loadProductWriteHelpers()
            await runBulkProductUpdates(buildProductBulkInfoUpdates(bulkEditForm))
          }}>{tr('bulk_edit_apply_to_count', 'Apply to {count} products').replace('{count}', String(selectedVisibleCount))}</button>
        </div>
      )}

      {hasSelected && bulkEditMode === 'pricing' && (
        <div className="mb-2 rounded-xl border border-primary-200 bg-white px-4 py-3 dark:border-primary-700 dark:bg-zinc-800">
          <p className="text-xs text-gray-500 mb-2">{(() => {
            const [pre, post] = tr('bulk_edit_update_pricing_for_count', 'Update pricing for {count} products').split('{count}')
            return <>{pre}<strong>{selectedVisibleCount}</strong>{post}</>
          })()}</p>
          <div className="grid grid-cols-2 gap-2">
            <div><label className="text-xs text-gray-500 block mb-1">{tr('selling_price_usd', 'Selling price (USD)')}</label>
              <input className="input text-xs py-1" type="number" step="0.01" min="0" value={bulkEditForm.selling_price_usd??''} onChange={e=>setBulkEditForm(f=>({...f,selling_price_usd:e.target.value}))} placeholder={tr('leave_blank_to_keep', 'Leave blank to keep')} /></div>
            <div><label className="text-xs text-gray-500 block mb-1">{tr('selling_price_khr', 'Selling price (KHR)')}</label>
              <input className="input text-xs py-1" type="number" step="0.01" min="0" value={bulkEditForm.selling_price_khr??''} onChange={e=>setBulkEditForm(f=>({...f,selling_price_khr:e.target.value}))} placeholder={tr('leave_blank_to_keep', 'Leave blank to keep')} /></div>
            {/* Was the "VIP Price" pair writing special_price_usd/khr. The
                2026-09-04 ruling deleted that tier, so these now edit the
                wholesale price -- the same numbers, since migration 0111 moved
                them across. Labels come from the wholesale_price_*_full keys
                that already exist in both packs. buildProductBulkPricingUpdates
                already accepts wholesale_price_* so the write path needs
                nothing new. */}
            <div><label className="text-xs text-gray-500 block mb-1">{tr('wholesale_price_usd_full', 'Wholesale (USD)', 'តម្លៃបោះដុំ (USD)')}</label>
              <input className="input text-xs py-1" type="number" step="0.01" min="0" value={bulkEditForm.wholesale_price_usd??''} onChange={e=>setBulkEditForm(f=>({...f,wholesale_price_usd:e.target.value}))} placeholder={tr('leave_blank_to_keep', 'Leave blank to keep')} /></div>
            <div><label className="text-xs text-gray-500 block mb-1">{tr('wholesale_price_khr_full', 'Wholesale (KHR)', 'តម្លៃបោះដុំ (KHR)')}</label>
              <input className="input text-xs py-1" type="number" step="0.01" min="0" value={bulkEditForm.wholesale_price_khr??''} onChange={e=>setBulkEditForm(f=>({...f,wholesale_price_khr:e.target.value}))} placeholder={tr('leave_blank_to_keep', 'Leave blank to keep')} /></div>
            {canEditCosts ? <><div><label className="text-xs text-gray-500 block mb-1">{tr('purchase_price_usd', 'Cost price (USD)')}</label>
              <input className="input text-xs py-1" type="number" step="0.0001" min="0" value={bulkEditForm.purchase_price_usd??''} onChange={e=>setBulkEditForm(f=>({...f,purchase_price_usd:e.target.value}))} placeholder={tr('leave_blank_to_keep', 'Leave blank to keep')} /></div>
            <div><label className="text-xs text-gray-500 block mb-1">{tr('purchase_price_khr', 'Cost price (KHR)')}</label>
              <input className="input text-xs py-1" type="number" step="0.0001" min="0" value={bulkEditForm.purchase_price_khr??''} onChange={e=>setBulkEditForm(f=>({...f,purchase_price_khr:e.target.value}))} placeholder={tr('leave_blank_to_keep', 'Leave blank to keep')} /></div></> : null}
          </div>
          <p className="text-xs text-gray-400 mt-1">{tr('bulk_price_khr_auto_note', 'KHR prices will auto-calculate at current exchange rate')}</p>
          <button disabled={bulkActionBusy} className="btn-primary mt-3 px-4 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-60" onClick={async () => {
            const { buildProductBulkPricingUpdates } = await loadProductWriteHelpers()
            await runBulkProductUpdates(buildProductBulkPricingUpdates(bulkEditForm))
          }}>{tr('bulk_edit_apply_to_count', 'Apply to {count} products').replace('{count}', String(selectedVisibleCount))}</button>

          {/* Relative adjustment, kept in the same panel as the absolute
              "set every price to X" fields above but visually separated,
              because the two are easy to confuse and one of them flattens a
              mixed catalogue to a single value. The wording states which is
              which rather than relying on the person inferring it. */}
          <div className="mt-4 border-t border-gray-200 pt-3 dark:border-zinc-700">
            <p className="mb-2 text-xs font-medium text-gray-600 dark:text-gray-300">
              {tr('bulk_price_adjust_title', 'Or raise / lower prices by an amount')}
            </p>
            <div className="flex flex-wrap items-end gap-2">
              <div>
                <label className="mb-1 block text-xs text-gray-500">{tr('bulk_price_direction', 'Direction')}</label>
                <AppSelect
                  ariaLabel={tr('bulk_price_direction', 'Direction')}
                  className="text-xs"
                  value={String(bulkEditForm.adjust_direction || 'increase')}
                  options={[
                    { value: 'increase', label: tr('bulk_price_increase', 'Increase') },
                    { value: 'decrease', label: tr('bulk_price_decrease', 'Decrease') },
                  ]}
                  onChange={(value) => setBulkEditForm((f) => ({ ...f, adjust_direction: value }))}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-gray-500">{tr('bulk_price_amount', 'Amount')}</label>
                <input
                  className="input w-24 py-1 text-xs"
                  type="number"
                  step="0.01"
                  min="0"
                  value={String(bulkEditForm.adjust_amount ?? '')}
                  onChange={(e) => setBulkEditForm((f) => ({ ...f, adjust_amount: e.target.value }))}
                  placeholder="0.00"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-gray-500">{tr('currency', 'Currency')}</label>
                <AppSelect
                  ariaLabel={tr('currency', 'Currency')}
                  className="text-xs"
                  value={String(bulkEditForm.adjust_currency || 'usd')}
                  options={[
                    { value: 'usd', label: 'USD' },
                    { value: 'khr', label: 'KHR' },
                  ]}
                  onChange={(value) => setBulkEditForm((f) => ({ ...f, adjust_currency: value }))}
                />
              </div>
            </div>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
              {([
                ['adjust_selling', tr('selling_price', 'Selling price'), true],
                // Was 'adjust_special' labelled "Special price". Renamed with
                // the tier by the 2026-09-04 ruling; both adjustment paths
                // accept wholesale_price_* (BulkPriceField in
                // productWriteHelpers.ts for the selected-rows path,
                // BULK_PRICE_FIELDS in cloudflare/src/routes/products.ts for
                // the catalog-wide one), so the toggle keeps working.
                ['adjust_wholesale', tr('wholesale_price', 'Wholesale price', 'តម្លៃបោះដុំ'), false],
                ['adjust_cost', tr('cost_price', 'Cost price'), false],
              ] as const).filter(([key]) => key !== 'adjust_cost' || (canEditCosts && canViewCosts)).map(([key, label, defaultOn]) => (
                <label key={key} className="inline-flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-300">
                  <input
                    type="checkbox"
                    checked={bulkEditForm[key] === undefined ? defaultOn : !!bulkEditForm[key]}
                    onChange={(e) => setBulkEditForm((f) => ({ ...f, [key]: e.target.checked }))}
                  />
                  {label}
                </label>
              ))}
            </div>
            <label className="mt-2 inline-flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-300">
              <input
                type="checkbox"
                checked={!!bulkEditForm.adjust_skip_zero}
                onChange={(e) => setBulkEditForm((f) => ({ ...f, adjust_skip_zero: e.target.checked }))}
              />
              {tr('bulk_price_skip_zero', 'Skip products priced 0 (not yet priced)')}
            </label>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                disabled={bulkActionBusy}
                className="btn-secondary px-4 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-60"
                onClick={runBulkProductPriceAdjustment}
              >
                {tr('bulk_price_apply_adjustment', 'Apply adjustment')}
              </button>
              {/* P3: the explicit whole-system scope -- server-side set
                  UPDATEs with a true preview count; never materializes the
                  catalog's ids in the client, and has NO undo (stated in
                  the confirm). */}
              {/* The Worker gates this route on Edit product AND the catalog-wide manage_lookups action (5 Oct 2026), so the Employee default never sees it. */}
              {canManageLookups && can('products', 'edit') ? (
              <button
                disabled={bulkActionBusy}
                className="rounded-lg border border-amber-300 px-4 py-1.5 text-xs font-medium text-amber-700 hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-amber-600/50 dark:text-amber-300 dark:hover:bg-amber-900/20"
                onClick={() => runBulkPriceAdjustAllProducts()}
              >
                {tr('bulk_price_apply_all', 'Apply to ALL products in the system…')}
              </button>
              ) : null}
            </div>
            {canManageLookups && can('products', 'edit') && catalogPricePending.length > 0 ? (
              <div className="mt-2 text-xs text-amber-700 dark:text-amber-300">
                <p><Sentences text={tr('bulk_price_pending_recovery', 'This saved adjustment may already have completed. Recover the original request without applying it again.')} /></p>
                {catalogPricePending.map(saved => <button key={saved.payload.client_request_id} disabled={bulkActionBusy} className="btn-secondary mt-1 mr-2 px-3 py-1 text-xs" onClick={() => runBulkPriceAdjustAllProducts(saved)}>
                  {tr('bulk_price_recover_saved', 'Recover saved adjustment')}: {saved.payload.direction === 'decrease' ? '−' : '+'}{saved.payload.amount} · {saved.payload.fields.map(bulkFieldLabel).join(', ')}
                </button>)}
              </div>
            ) : null}
          </div>
        </div>
      )}

      {hasSelected && bulkEditMode === 'stock' && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5 rounded-xl border border-primary-200 bg-white px-2 py-2 dark:border-primary-700 dark:bg-zinc-800">
          <div role="group" aria-label={tr('bulk_edit_adjust_stock_for_count', 'Adjust stock for {count} products').replace('{count}', String(selectedVisibleCount))} className="grid basis-full grid-cols-3 gap-1 rounded-lg bg-gray-100 p-0.5 dark:bg-zinc-700 sm:basis-auto">
            {(['add', 'remove', 'set'] as const).map((mode) => {
              const active = (bulkEditForm.action || 'add') === mode
              const tone = mode === 'add' ? 'bg-emerald-600' : mode === 'remove' ? 'bg-red-600' : 'bg-amber-500'
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setBulkEditForm((f) => ({ ...f, action: mode }))}
                  className={`h-8 rounded-md px-3 text-xs font-semibold ${active ? `${tone} text-white` : 'text-gray-600 dark:text-gray-300'}`}
                >
                  {tr(`adjust_${mode}`, mode === 'add' ? 'Add' : mode === 'remove' ? 'Remove' : 'Set')}
                </button>
              )
            })}
          </div>
          <input
            className="input h-9 w-20 text-sm tabular-nums"
            type="number"
            min="0"
            aria-label={tr('quantity', 'Quantity')}
            title={tr('quantity', 'Quantity')}
            placeholder={tr('quantity', 'Quantity')}
            value={bulkEditForm.qty ?? 1}
            onChange={(e) => setBulkEditForm((f) => ({ ...f, qty: e.target.value }))}
          />
          <button disabled={bulkActionBusy} className="btn-primary h-9 min-w-0 flex-1 px-3 text-sm disabled:cursor-not-allowed disabled:opacity-60 sm:flex-none" onClick={openBulkStockSession}>
            {tr('bulk_edit_apply_to_count', 'Apply to {count} products').replace('{count}', String(selectedVisibleCount))}
          </button>
        </div>
      )}

      {hasSelected && bulkEditMode === 'branch' && (
        <div className="mb-2 rounded-xl border border-primary-200 bg-white px-4 py-3 dark:border-primary-700 dark:bg-zinc-800">
          <p className="text-xs text-gray-500 mb-2">{(() => {
            const [pre, post] = tr('bulk_edit_move_stock_to_branch_for_count', 'Move stock to a branch for {count} products').split('{count}')
            return <>{pre}<strong>{selectedVisibleCount}</strong>{post}</>
          })()}</p>
          <div className="flex gap-2 flex-wrap items-end">
            <div><label className="text-xs text-gray-500 block mb-1">{tr('target_branch', 'Target Branch')}</label>
              <AppSelect
                value={bulkEditForm.branchId || ''}
                onChange={(nextValue) => setBulkEditForm(f => ({ ...f, branchId: nextValue }))}
                ariaLabel={tr('target_branch', 'Target Branch')}
                className="w-full min-w-[10rem]"
                buttonClassName="min-h-8 w-full rounded-xl py-1 text-xs"
                optionClassName="text-xs"
                options={[
                  { value: '', label: tr('select_branch', 'Select branch') },
                  ...branches
                    .filter(b => b.id != null && b.name)
                    .map(b => ({ value: b.id as string | number, label: String(b.name) })),
                ]}
              />
            </div>
            <button disabled={bulkActionBusy} className="btn-primary px-4 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-60" onClick={() => { if (bulkEditForm.branchId) { handleBulkChangeBranch(bulkEditForm.branchId) } else notify(tr('select_branch_first', 'Select a branch first'),'error') }}>{tr('move_stock', 'Move Stock')}</button>
          </div>
        </div>
      )}
      {/* A-Z filter row removed (Aug 19 2026 UI request): it narrowed the
          list to one letter, which duplicated what the list's own A/B/C...
          section headers already show, and it isn't needed to browse by
          letter -- the AlphaIndexRail below (fixed, vertical, near the
          sidebar) jumps to a section instead of hiding everything else.
          initialFilter/initialOptions plumbing removed with it below. */}

      {/* Keep the result surface explicitly width-bounded. Its compact visual
          density comes from the rows/cards themselves; widening a zoomed
          wrapper caused mobile WebKit and the clipped page scroll root to
          cut off the right side of cards and the final Stock/Qty column. */}
      <div className="products-list-density-90">
        <ProductsListSurface
          allVisibleProducts={allVisibleProducts}
          collapsedProductGroups={collapsedProductGroups}
          collapsedProductSections={collapsedProductSections}
          getGroupSummaryParts={getGroupSummaryParts}
          initialDesktopRevealReady={loadedOnceRef.current || !loading}
          isSelectionScopeFullySelected={isSelectionScopeFullySelected}
          isSelectionScopePartiallySelected={isSelectionScopePartiallySelected}
          allVisibleIds={visibleIds}
          columns={productColumns}
          columnChooser={columnChooser}
          userId={user?.id}
          loading={loading}
          productSections={productSections}
          productTotal={searchTooShort ? 0 : productTotal}
          productTotalLabel={productSummaryLabel}
          refreshingProducts={refreshingProducts}
          scanMiss={scanMiss}
          onCreateFromScan={canAddProduct ? openCreateFromScan : undefined}
          onClearFilters={clearAllFilters}
          renderDesktopProductRow={renderDesktopProductRow}
          bindGroupHold={bindGroupHold}
          renderGroupActions={renderGroupActions}
          renderGroupTaggedRows={renderGroupTaggedRows}
          renderGroupTaggedCards={renderGroupTaggedCards}
          renderGroupThumbnail={renderGroupThumbnail}
          renderMobileProductCard={renderMobileProductCard}
          selectionModeActive={selectionModeActive}
          t={t}
          toggleProductGroup={toggleProductGroup}
          toggleProductSection={toggleProductSection}
          toggleSelectionScope={toggleSelectionScope}
          tr={tr}
          visibleProducts={visibleProducts}
        />
      </div>

      {/* P3-L6: "Remove entirely" / "Restore to sellable" for a held row.
          Both reload the held rows AND the products themselves -- a restore
          moves units back into branch stock, so the sellable numbers on this
          page are stale until the products are re-read. */}
      {taggedAction ? (
        <TaggedStockActionModal
          action={taggedAction}
          tr={tr}
          notify={notify}
          onClose={() => setTaggedAction(null)}
          onDone={() => { void productApi.invalidateProductReadCacheForReconciliation().catch(() => undefined).then(() => load(true)) }}
        />
      ) : null}

      <AlphaIndexRail letters={visibleLetters} onJump={jumpToLetter} label={t('jump_to_letter') || 'Jump to letter'} />

      {/* Second, non-sticky copy of pagination below the list -- same
          control, same state, just so paging through a long list doesn't
          require scrolling back up to the bar above the search row. */}
      <div className={searchTooShort ? 'hidden' : 'mt-2 flex justify-center'}>
        {productsPager}
      </div>

      </>)}

      {/* D1 (Part 415) / Y15: the user's Stock Change ledger -- every
          recorded stock action with its derived running balance. It used to
          be a folded "reports" card at the bottom of the products listing;
          it is now its own page section (reached from the header switcher),
          so it renders full instead of collapsed. It carries its own view
          switcher, search and date-range filter row, so only a one-line
          hint is added here. Read-only over existing movement history (its
          own lazy chunk, loaded when the section is first opened). Image-only
          users never reach this component at all (the Products() wrapper
          routes them to the restricted view), and the endpoint independently
          requires a real products/inventory tier. */}
      {activeProductSection === 'stock_changes' && (
        <div className="mt-1">
          {/* The one-line hint that used to sit here moved INTO the section,
              behind an InfoHint next to the total (density: instructions go
              into the info toolkit, not inline above the layout). */}
          <Suspense fallback={<div className="py-6 text-center text-sm text-gray-400">{t('loading') || 'Loading'}...</div>}>
            <StockChangeSection t={t} onRegisterActions={setLedgerActions} />
          </Suspense>
        </div>
      )}

      {activeProductSection === 'stock_in_sessions' && canAdjustInventoryStock ? (
        <div className="mt-1">
          {/* This section is deliberately bundled with Products. It is small,
              and fetching it as a second lazy chunk exactly when the user
              clicked the tab allowed an old app shell/new deployment asset
              mismatch to reject the import and trip the page-wide boundary
              even though the API request itself returned 200. */}
          <StockInSessionsSection t={t} notify={notify} branches={branches} onChanged={() => void load(true)} />
        </div>
      ) : null}

      {/* Duplicates review section -- mirrors the contacts Possible
          Duplicates panel for the product catalog. "Open" on a row jumps
          resolution happens IN PLACE via the tab's own edit float — it
          never navigates away (user, Aug 30). */}
      {activeProductSection === 'duplicates' && canMergeDuplicates && (
        <div className="mt-1">
          <Suspense fallback={<div className="py-6 text-center text-sm text-gray-400">{t('loading') || 'Loading'}...</div>}>
            <ProductDuplicatesTab
              t={t}
              notify={notify}
              canRemoveProduct={canRemoveProduct}
              onMergeLeadingZero={openLeadingZeroMergeReview}
              // N2: a tap on a conflict row opens the same product preview a
              // Products row opens, read fresh by id (the sweep's row is thin).
              onPreviewProduct={(productId) => {
                void fetchProductsByIds([productId])
                  .then((rows) => { if (rows[0]) setDetailProduct(rows[0]) })
                  .catch(() => notify(t('could_not_load_product') || 'Could not load this product', 'error'))
              }}
            />
          </Suspense>
        </div>
      )}

      {canViewCosts && costFloatProduct ? (
        <CostCalculationFloat
          productId={costFloatProduct.id as number | string}
          productName={String(costFloatProduct.name || '')}
          onClose={() => setCostFloatProduct(null)}
          fmtUSD={fmtUSD}
          fmtKHR={fmtKHR}
          t={(key, fallback) => t(key) || fallback}
        />
      ) : null}

      {/* Product detail modal */}
      {detailProduct && (
        <Suspense fallback={null}>
          <ProductDetailModal
            key={Number(detailProduct.id) || 0}
            p={{
              ...detailProduct,
              name: String(detailProduct.name || ''),
              stock_quantity: Number(detailProduct.stock_quantity || 0),
              selling_price_usd: Number(detailProduct.selling_price_usd || 0),
              image_path: detailProduct.image_path || undefined,
            }}
            catMap={catMap}
            unitMap={unitMap}
            brandColorMap={brandColorMap}
            fmtUSD={fmtUSD}
            navigateTo={navigateTo}
            fmtKHR={fmtKHR}
            t={t}
            onEdit={canEditProduct ? () => { setDetailProduct(null); openProductFormTab(detailProduct, 'basic') } : undefined}
            onAddVariant={canAddVariant ? () => { setVariantModal(detailProduct); setDetailProduct(null) } : undefined}
            onAdjustStock={canAdjustInventoryStock ? () => { setDetailProduct(null); setStockSession({ mode: 'add', product: detailProduct }) } : undefined}
            onClose={()=>setDetailProduct(null)}
            onImageClick={(src, gallery, startIndex = 0) => {
              const sourceGallery = buildProductLightboxGalleryInput(src, gallery)
              openLightbox(sourceGallery, startIndex, String(detailProduct?.name || ''))
            }}
            onManageBatches={() => setManageBatchesProduct(detailProduct)}
          />
        </Suspense>
      )}

      {stockSession ? (
        <Suspense fallback={null}>
          <FastStockInModal
            branchOptions={branchSelectOptions}
            defaultBranchId={branchFilter !== 'all' ? branchFilter : (defaultBranchId || null)}
            initialMode={stockSession.mode}
            initialProduct={sessionProduct(stockSession.product)}
            initialLines={stockSession.lines}
            legacyDraft={stockSession.legacyDraft ?? null}
            onPrepareProduct={canAddProduct ? prepareProductForSession : undefined}
            brandOptions={brandOptions}
            canCreateProducts={canAddProduct}
            tr={tr}
            notify={notify}
            exchangeRate={exchangeRate}
            onClose={() => setStockSession(null)}
            onDone={() => {
              const productIds = stockSessionSavedScope()?.productIds ?? []
              void (productIds.length === 1 ? refreshAdjustedProduct(productIds[0]) : load(true))
            }}
            onMinimize={canAdjustInventoryStock ? (label: string) => {
              minimizeWork({
                key: 'fast-stockin',
                kind: 'fast_stockin',
                ...FAST_STOCK_IN_RESTORE_HOST,
                label,
                draftKey: scopedWorkDraftKey('fast_stockin'),
                requiredPermission: { permissionKey: 'inventory', actionKey: 'adjust' },
              })
              notify(tr('minimized_to_chip', 'Minimized. Pick it back up from the chip — nothing was lost.', 'បានបង្រួម។ បន្តវាឡើងវិញពីស្លាក — គ្មានអ្វីបាត់បង់ទេ។'), 'info')
            } : undefined}
          />
          {restoringStockAdjustRef.current ? <StockAdjustRestoreCommit onCommit={commitStockAdjustRestore} /> : null}
        </Suspense>
      ) : null}

      {reasonsManagerOpen ? (
        <Suspense fallback={null}>
          <StockReasonsManagerModal initialTab="adjust" onClose={() => setReasonsManagerOpen(false)} />
        </Suspense>
      ) : null}

      {manageBatchesProduct ? (
        <Suspense fallback={null}>
          <ManageBatchesModal
            product={manageBatchesProduct}
            branchSelectOptions={branchSelectOptions}
            defaultBranchId={defaultBranchId}
            notify={notify}
            onClose={() => setManageBatchesProduct(null)}
            onChanged={() => load(true)}
            canEditBatches={canAdjustInventoryStock}
            canChangeSupplier={canEditSupplier}
            t={t}
            tr={tr}
          />
        </Suspense>
      ) : null}

      {lightbox && lightbox.images?.length ? (
        <Suspense fallback={null}>
          <ImageGalleryLightbox
            open={!!(lightbox && lightbox.images?.length)}
            title={lightbox?.title || detailProduct?.name || t('products')}
            images={lightbox?.images || []}
            index={lightbox?.index || 0}
            onClose={() => setLightbox(null)}
            onIndexChange={(index) => setLightbox((curr) => toLightboxState(updateProductLightboxIndex(curr, index), curr))}
            labels={{
              prev: t('prev') || 'Prev',
              next: t('next') || 'Next',
              imageCount: '{current}/{total}',
              dotsLabel: 'Image {current} of {total}',
              close: t('close') || 'Close',
              zoomIn: t('zoom_in'),
              zoomOut: t('zoom_out'),
            }}
          />
        </Suspense>
      ) : null}

      {modal==='form' && (
        <Suspense fallback={null}>
          <ProductForm
            product={modalProduct}
            draftScope={scanCreateBarcode ? `scan-miss-${scanCreateBarcode}` : 'standalone-create'}
            createDefaults={scanCreateDefaults}
            categories={categoryOptions}
            units={unitOptions}
            branches={branchOptions}
            brandOptions={brandOptions}
            groupCandidates={products.map((product) => ({
              id: product.id,
              name: String(product.name || ''),
            }))}
            initialTab={formInitialTab}
            onSave={(payload, opened) => handleSaveWithGallery((payload || {}) as unknown as ProductRecord, opened as unknown as ProductRecord | null)}
            onClose={()=>{setModal(null);setSelected(null);setFormInitialTab('basic')}}
            // S4-20: minimizing is silent otherwise -- the form just
            // vanishes, which reads as lost work. Say where it went.
            onMinimize={scanCreateBarcode ? undefined : (label: string, detail?: { draftKey: string; productId: EntityId | null }) => {
              if (modalProduct) {
                const productId = Number(detail?.productId || modalProduct.id || 0)
                const draftKey = String(detail?.draftKey || '')
                if (!productId || !draftKey) {
                  notify(tr('unable_to_minimize', 'Not minimized', 'មិនបានបង្រួម'), 'error')
                  return
                }
                minimizeWork({
                  key: `edit-product-${productId}`,
                  kind: 'edit_product',
                  pageId: 'products',
                  label,
                  payload: { productId },
                  draftKey,
                  requiredPermission: { permissionKey: 'products', actionKey: 'edit' },
                })
              } else {
                minimizeWork({
                  key: 'add-product',
                  kind: 'add_product',
                  pageId: 'products',
                  label,
                  draftKey: detail?.draftKey || scopedWorkDraftKey('product_new_standalone-create'),
                  requiredPermission: { permissionKey: 'products', actionKey: 'add' },
                })
              }
              setModal(null); setSelected(null); setFormInitialTab('basic')
              notify(tr('minimized_to_chip', 'Minimized. Pick it back up from the chip — nothing was lost.', 'បានបង្រួម។ បន្តវាឡើងវិញពីស្លាក — គ្មានអ្វីបាត់បង់ទេ។'), 'info')
            }}
            // ProductForm draws its Delete on onDelete alone (its footer comment), so the host decides: only a role with products:delete
            // is handed one. A Review-tier role keeps it -- its delete is queued for approval.
            onDelete={selected && canRemoveProduct ? () => { const target = selected; setModal(null); setSelected(null); setFormInitialTab('basic'); handleDelete(target) } : undefined}
            t={t}
            usdSymbol={usdSymbol}
            khrSymbol={khrSymbol}
            exchangeRate={exchangeRate}
            user={user}
          />
        </Suspense>
      )}
      {variantModal && (
        <Suspense fallback={null}>
          <VariantFormModal
            parent={toVariantParentProduct(variantModal)!}
            units={unitOptions}
            branches={branchOptions}
            user={user}
            onClose={()=>setVariantModal(null)}
            onDone={handleVariantDone}
            t={t}
            usdSymbol={usdSymbol}
          />
        </Suspense>
      )}
      {modal==='cats' && (
        <Suspense fallback={null}>
          <ManageCategoriesModal onClose={()=>{setModal(null);load()}} onReviewSelection={handleLookupReviewSelection} t={t} />
        </Suspense>
      )}
      {modal==='brands' && (
        <Suspense fallback={null}>
          <ManageBrandsModal onClose={()=>setModal(null)} onDone={load} onReviewSelection={handleLookupReviewSelection} user={user} t={t} />
        </Suspense>
      )}
      {modal==='units' && (
        <Suspense fallback={null}>
          <ManageUnitsModal onClose={()=>{setModal(null);load()}} onReviewSelection={handleLookupReviewSelection} t={t} />
        </Suspense>
      )}
      {modal==='bulk' && (
        <Suspense fallback={null}>
          <ImportModeWizard onClose={()=>setModal(null)} onDone={() => { void load() }} t={t} products={products} branches={branchOptions} />
        </Suspense>
      )}
      {exportFieldsOpen && (
        <Suspense fallback={null}>
          <ExportFieldsModal
            rowCount={filtered.length}
            omit={seesSupplier ? undefined : ['supplier']}
            scopes={productExportScopes.map((scope) => ({ id: scope.id, label: scope.label, count: scope.count }))}
            selectedScopeId={exportScopeId}
            onScopeChange={setExportScopeId}
            onClose={() => setExportFieldsOpen(false)}
            onConfirm={(groups, format) => {
              setExportFieldsOpen(false)
              const scope = productExportScopes.find((s) => s.id === exportScopeId) || productExportScopes[0]
              // 'full' scope explicitly means "ignore filters" (see
              // buildProductExportScopes' own comment/label for it) -- the
              // branch filter is one of those filters, so Stock_Quantity
              // there should stay the real cross-branch aggregate, not one
              // branch's row. 'visible'/'selected' both respect the
              // current filters otherwise, so they should respect the
              // branch filter's own number too -- see
              // buildProductExportRows' branchId comment for why this
              // matters (an unscoped export while branch-filtered used to
              // write every OTHER branch's stock into Stock_Quantity too).
              const branchId = scope?.id !== 'full' && branchFilter !== 'all' ? branchFilter : undefined
              void exportProductsCsv(scope?.rows ?? filtered, scope?.filePrefix ?? 'products', groups, branchId, format)
            }}
            t={t}
          />
        </Suspense>
      )}
      {mergeDuplicatesReviewOpen && (
        <MergeDuplicatesReviewModal
          t={t}
          onClose={() => {
            const active = mergeDuplicatesAbortRef.current
            leadingZeroRequestGenerationRef.current += 1
            leadingZeroPreviewGenerationRef.current += 1
            active?.abort()
            if (active) {
              mergeDuplicatesAbortRef.current = null
              leadingZeroWriteInFlightRef.current = false
              setMergeDuplicatesBusy(false)
            }
            setMergeDuplicatesReviewOpen(false)
            if (active) void load(true)
          }}
          onConfirm={mergeDuplicatesScope === 'leading_zero' ? handleLeadingZeroMerge : handleMergeDuplicates}
          onLoadPreview={loadMergeDuplicatesPreview}
          recoveryNotice={mergeDuplicatesRecovery}
          working={mergeDuplicatesBusy}
          scope={mergeDuplicatesScope}
        />
      )}
      {zeroQuantityCleanupOpen && (
        <ZeroQuantityCleanupModal
          t={t}
          onClose={() => { if (!zeroQuantityCleanupBusy) setZeroQuantityCleanupOpen(false) }}
          onLoadPreview={loadZeroQuantityCandidates}
          onConfirmDelete={handleZeroQuantityDelete}
          working={zeroQuantityCleanupBusy}
        />
      )}
      {wireImagesOpen && (
        <WireImagesReviewModal
          t={t}
          onClose={() => { if (!wireImagesBusy) setWireImagesOpen(false) }}
          onLoadPreview={loadWireImagesPreview}
          onConfirmWire={handleWireImages}
          onUnwire={handleUnwireImages}
          working={wireImagesBusy}
        />
      )}
      {pendingDelete && pendingDelete.ids.length > 0 && (
        <DeleteConfirmModal
          t={t}
          onClose={() => {
            if (deleteConfirmBusy) return
            // Mirrors the old confirm()-cancel path: release whichever
            // in-flight guard was claimed when the modal was opened.
            if (pendingDelete.ids.length === 1) finishSingleAction(productDeleteInFlightRef)
            else finishSingleAction(bulkActionInFlightRef)
            setPendingDelete(null)
          }}
          onConfirm={runPendingDeleteConfirmed}
          summary={summarizeDeleteImpact(snapshotProductsByIds(pendingDelete.ids))}
          working={deleteConfirmBusy}
          undoable={pendingDelete.ids.length <= BULK_DELETE_JOB_THRESHOLD && !snapshotProductsByIds(pendingDelete.ids).some((snapshot) => snapshotHoldsStock(snapshot))}
        />
      )}

      {/* The merge/remove stock decision behind an exact-duplicate "Keep this". */}
      {mergeStockChoiceDialog}
      {stockKindNoteDialog}
      {confirmDialog}
    </div>
  )
}
