import Sentences from '../shared/Sentences.tsx'
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import ArrowLeft from 'lucide-react/dist/esm/icons/arrow-left.js'
import Check from 'lucide-react/dist/esm/icons/check.js'
import Undo2 from 'lucide-react/dist/esm/icons/undo-2.js'
import ClipboardPlus from 'lucide-react/dist/esm/icons/clipboard-plus.js'
import Eye from 'lucide-react/dist/esm/icons/eye.js'
import History from 'lucide-react/dist/esm/icons/history.js'
import Lock from 'lucide-react/dist/esm/icons/lock.js'
import Play from 'lucide-react/dist/esm/icons/play.js'
import RotateCcw from 'lucide-react/dist/esm/icons/rotate-ccw.js'
import Unlock from 'lucide-react/dist/esm/icons/unlock.js'
import X from 'lucide-react/dist/esm/icons/x.js'
import { useApp, type AppContextCoreValue } from '../../app/AppContextCore.tsx'
import { claimSyncProblemPresentation } from '../../utils/syncProblemLifecycle.ts'
import { loadErrorClass, pausedUntilOf, readBudgetSentence } from '../../api/readBudgetShed.ts'
import { captureActorReadScope, captureActorWriteIdentity, isActorReadScopeCurrent, isActorWriteIdentityCurrent } from '../../api/actorReadScope.ts'
import { captureInventoryCheckWriteScope, changeInventoryCheckSession, createInventoryCheckSession, readInventoryCheckHistory, readInventoryCheckList, readInventoryCheckLots, readInventoryCheckOverlay, readInventoryCheckProducts, readInventoryCheckSession, readInventoryCheckSessions, saveInventoryCheckObservation, submitInventoryCheckCounts, type InventoryCheckApproval, type InventoryCheckSession, type InventoryCheckSessionItem, type InventoryCheckTask } from '../../api/inventoryChecksTransport.ts'
import type { QueryParams } from '../../api/query.ts'
import { currentDataEpoch } from '../../api/dataEpoch.ts'
import { peekProductSearch, primeProductSearch, getProductFilters } from '../../api/productReadTransport.ts'
import { searchProductIndex } from '../../api/productSearchIndex.ts'
import { createClientRequestId } from '../../api/requestIds.ts'
import { getInventoryCheckAccess, type InventoryCheckAccess } from '../../utils/inventoryCheckAccess.ts'
import { effectivePermissions, isAdminControlUser } from '../../utils/permissions.ts'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { clearWorkDraft, flushPendingWorkDraft, readWorkDraft, scheduleWorkDraftWrite, scopedWorkDraftKey, writeWorkDraft } from '../../utils/workDrafts.ts'
import { isDraftAuthorityCurrent } from '../../utils/draftAuthority.ts'
import { useFrozenDraftAuthority } from '../../utils/useFrozenDraftAuthority.ts'
import { getDirtyWork, registerDirtyWork } from '../../utils/dirtyWork.ts'
import { fmtDateOnly, fmtDateTime24 } from '../../utils/formatters.ts'
import { useColumnPreferences } from '../shared/useColumnPreferences.ts'
import { SALES_COLUMNS, salesChooserColumns, salesColumnsFor, salesColumnsSurfaceKey, shownSalesColumns, readSalesDays, writeSalesDays, type SalesColumn, type SalesDays } from './config/inventoryCheckSalesColumns.ts'
import { salesCellText, salesIdsOf } from './inventoryCheckSalesFigures.ts'
import { useInventorySalesFigures } from './useInventorySalesFigures.ts'
import InventoryCheckSalesControls from './InventoryCheckSalesControls.tsx'
import { isExactBarcodeHit } from '../../utils/scanExactHit.ts'
import { stockSessionSavedScope } from '../../utils/stockSessionBusy.ts'
import { foldNativeDigits } from '../../utils/searchMatch.ts'
import { useSavedStockReasons } from '../../utils/useSavedStockReasons.ts'
import { useIsCompactViewport } from '../../utils/useViewport.ts'
import type { InventoryCheckListStatus, InventoryCheckLotRow, InventoryCheckObservation, InventoryCheckPatch, InventoryCheckProduct } from '../../types/inventoryChecks.ts'
import InventoryCheckControls, { countActiveFilters, type InventoryCheckFilters } from './InventoryCheckControls.tsx'
import InventoryCheckRows, { InventoryCheckSheetHeader, type InventoryCheckFocusRequest } from './InventoryCheckRows.tsx'
import InventoryCheckListRows, { InventoryCheckIssueBar, InventoryCheckListHeader, InventoryCheckSelectionBar, type ListDraft, type ListSales } from './InventoryCheckListRows.tsx'
import type { CountCause } from './InventoryCheckCause.tsx'
import InventoryCheckTaskDetailsSheet from './InventoryCheckTaskDetails.tsx'
import InventoryCheckTasksPager from './InventoryCheckTasksPager.tsx'
import InventoryCheckCountDetailsSheet from './InventoryCheckCountDetails.tsx'
import BranchPick from '../shared/BranchPick.tsx'
import { isMultiActive, parseMultiValues, toggleMultiValue } from '../../utils/multiSelect.ts'
import { useInventoryCheckOutsideCounts } from './useInventoryCheckOutsideCounts.ts'
import InventoryCheckTasksList, { countRecountable, TaskMoreButton, TaskNumber, TaskPicker, TasksHeader, TasksReadError, TaskStateChip } from './InventoryCheckTasksList.tsx'
import { inventoryCheckTasksOff, useInventoryCheckTasks } from './useInventoryCheckTasks.ts'
import { countOpenDone, onCountOpenAsked, wantedCountOpen } from '../../utils/countOpenRequest.ts'
import { filterScopeText, openTasksLimitText, progressOrAllText, taskSubmitOutcome, taskRefusalSentence, taskReview, taskScopeOf } from './inventoryCheckTaskText.ts'
import { countDraftBaseKey, judgeRestored, keepsMovedMark, markStockMoved, movedAwaitingConfirmation, parseCountDraft, serializeCountDraft, type CountDraftEntry } from './inventoryCheckCountDrafts.ts'
import { checkDaysOf, dayChipsOf, type CheckDay } from './inventoryCheckDays.ts'
import { finiteQuantity, parseCount } from './InventoryCheckCountEditor.tsx'
import { fixStockOpening, fixStockRequestId, type FixStockOpening } from './inventoryCheckFixStock.ts'
import { countCheck, countDiffers, countsByTotal, datesMissBranch, incompleteLotAnswers, lotLines, lotsSeenNow, lotTotals, splitSubmission, staleLotFigures, stockedDatesOf, uncountedDates, countAsks, type SubmissionLotLine } from './inventoryCheckLots.ts'
import { adjustStock } from '../../api/inventoryWriteTransport.ts'
import { readInventoryCheckSessionUnits, readInventoryCheckSessionUnitsAll, readInventoryCheckTaskDetails } from '../../api/inventoryChecksTransport.ts'
import { approveThenOfferSet, approveThenOfferSubject, type ShownUnits } from './inventoryCheckTaskApproveFlow.ts'
import { approveFiguresReview, approveReview, figuresFromCounted, figuresFromItems, figuresFromUnits, isStockMovedRefusal, isUnknownResult, OWN_REFUSALS, refusalCode, sendSetAgain, stockSetReview } from './inventoryCheckTaskApproval.ts'
import { draftAfterSet, rowSetBody, rowSetDatedUnits, rowSetReady, rowSetTotalUnit, seenIsNotNow } from './inventoryCheckRowSet.ts'
import { swallowSecondTap } from './dismissClickSwallow.ts'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import { oldListDropsStatus, productsServerOf, productsWireParams, sessionScopeParams, type ProductsServer } from './inventoryCheckProductsRequest.ts'
import { groupedParams, groupToAsk, type Grouping } from './inventoryCheckGroups.ts'
import { groupedListLoaded, loadGroupedList } from './inventoryCheckGroupChunk.ts'
import { activeBranchRows, soleActiveBranch } from '../../utils/branchCollapse.ts'
import { projectProduct } from './inventoryCheckProject.ts'
import type { PromotionRule } from '../../utils/promotionRules.ts'
import { loadWired, mergeWiredRows, NotWired, patchWiredLots, patchWiredRaw, readWiredRows, rememberWiredMode, wiredMode, wiredResult, chosenBranchIds, type Branch, type WiredAccess, type WiredDeps, type WiredExtras, type WiredList, type WiredRaw } from './inventoryWired.ts'
import { withAppliedStock } from './inventoryCheckApprovalLines.ts'
import { withAppliedRowStock } from './inventoryCheckAppliedRows.ts'
import { useInventoryCheckApproval } from './useInventoryCheckApproval.ts'
import { productSalesFocus, queueReportsFocus } from '../sales/reports/reportsFocus.ts'
import type { InventoryCheckHistoryResult } from './InventoryCheckHistoryFloat.tsx'
import InventoryCheckSessionsList, { ApprovalChip, InventoryCheckSessionFilterMenu, ProgressRing, SessionCounts, SessionStatusChip, initialSessionFilters, sessionDisplayName, type SessionListFilters } from './InventoryCheckSessionsList.tsx'
import HubSectionNav from '../shared/HubSectionNav.tsx'
import { hubAnchor, useHubSection } from '../shared/hubNavigation.ts'
import InfoHint from '../shared/InfoHint.tsx'
import SoleBranchLabel from '../shared/SoleBranchLabel.tsx'
import StatsRangeRow from '../shared/StatsRangeRow.tsx'
import StatsStrip, { type StatCardDef } from '../shared/StatsStrip.tsx'
import PaginationControls, { TopPager } from '../shared/PaginationControls.tsx'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { useSetCausesDialog } from './useSetCausesDialog.tsx'
import { useRecountDialog } from './useRecountDialog.tsx'
import { movedProducts } from './inventoryCheckTaskApproval.ts'
import { stockKindNoteRefusal, stockKindNoteWire, stockRuleAsk } from '../../utils/stockKindNote.ts'
import { toolbarIconButtonClassName } from '../shared/toolbarButtonStyles.ts'
import { unknownSaveFallback } from './inventoryCheckSaveText.ts'
import { statsPresetRange, type DateTimeRange } from '../shared/statsStripPresets.ts'

// The approval panel is only drawn on a submitted count's session: it loads when one is opened, not with the list.
const InventoryCheckApprovalPanel = lazyRetry(() => import('./InventoryCheckApprovalPanel.tsx'), 'inventory-check-approval')
const InventoryCheckGroupedList = lazyRetry(loadGroupedList, 'inventory-check-groups')
// The product detail and the session history are floats opened by a tap, never part of the first paint: their code loads as their own chunks, and starts loading once the list is on screen (below),
// so the first tap finds it already there.
const loadDetailFloat = () => import('./InventoryCheckDetail.tsx')
const loadHistoryFloat = () => import('./InventoryCheckHistoryFloat.tsx')
const InventoryCheckDetail = lazyRetry(loadDetailFloat, 'inventory-check-detail')
const InventoryCheckHistoryFloat = lazyRetry(loadHistoryFloat, 'inventory-check-history')
const FastStockInModal = lazyRetry(() => import('./FastStockInModal.tsx'), 'inventory-check-fix-stock')
// The calculated-cost float (a tap on the red cost value of a row, for a viewer who may see cost): its own chunk, read on demand only.
const CostCalculationFloat = lazyRetry(() => import('../shared/CostCalculationFloat.tsx'), 'inventory-check-cost-float')

type CheckSummary = Record<InventoryCheckListStatus, number> & { total: number }
type ProductsResult = {
  items: InventoryCheckProduct[]; total: number; page: number; pageSize: number; totalPages?: number
  branches: Array<{ id: number; name: string }>
  /** Set when the server speaks the check-status contract (ic_simple): rows carry their check facts and the status filter exists. */
  simple?: boolean
  /** The rows came from the wired list (ic_wired): the Products rows plus the overlay, sorted by created or name. */
  wired?: boolean
  /** Check counts and filter options come with page 1 and with a filter change, never with a page step (the page keeps the last ones). */
  summary?: (CheckSummary & { pending?: number; /** Products whose latest count waits for approval (the wired list; the old list sends none). */ waiting?: number; /** The dates of the last counts (wired list only), newest first. */ days?: CheckDay[]; tooLarge?: undefined }) | { /** Too many checked products to count: no counts, no dates, and the status and date filters are refused. */ tooLarge: true }
  facets?: { brands?: string[]; categories?: string[] }
  facetsLimited?: { brands: boolean; categories: boolean }
  /** The rules behind the rows' promotion prices (wired answers to a viewer with the price grant). */
  promotionRules?: PromotionRule[]
  /** What the server switches on for this answer (ic_fix_stock): Fix stock and the Sales link in the detail float. */
  /** Grouped read (the server advertised capabilities.groupings and the request asked for one). */
  grouping?: Grouping
  capabilities?: { groupings?: Array<'checked' | 'category'>; fixStock?: boolean; approveCounts?: boolean; lotCounts?: boolean; directSet?: boolean; lotLinesPerSubmission?: number; productsPerSubmission?: number }
}
/** creatorName rides along from the Sessions list: the single-session read does not send it. */
type Selection = { branchId: string; sessionId: string; /** The count task being counted (the Tasks section's task view); '' or absent: the board. */ taskId?: string; /** The branch list the Tasks board read before choosing the sole branch: the remount takes it along instead of reading it again. */ knownBranches?: Branch[]; creatorName?: string | null; bootstrapIntent?: ControlIntent; /** The open count was reached from the Tasks list, so leaving it goes back there. */ fromTasks?: boolean; /** Several branches chosen for looking: a comma list of two or more ids; `branchId` is then ''. */ look?: string }
/** What the remount after the sole branch was found carries: the open request's answer, so the remount sends no second list request. */
type WiredSeed = { list: WiredList; branches: Branch[]; extras: WiredExtras }
type Section = 'products' | 'sessions' | 'tasks'
type ControlIntent = { query: string; filters: InventoryCheckFilters; pagination: { section: Section; page: number }; pageSize: number; wired?: WiredSeed }
type Attempt = { productId: number; patch: InventoryCheckPatch; revision: number; sessionRevision: number; requestId: string }
/** A search that came from Enter, the camera or a scanner gun. Nothing is ever saved by it: it narrows the list and points at the one exact row. */
type Scan = { token: number; query: string; target: InventoryCheckFocusRequest['target'] }
// Definite server refusals (the request was answered and nothing was written). Each gets its own concise message;
// unlike an unknown outcome, the frozen attempt is dropped so the operator can correct and send a fresh request.
/** The sentence for a definite server refusal (the request was answered, nothing was written), or undefined for any other failure. The table loads on first use. */
async function knownRefusal(cause: unknown) {
  const code = (cause as { code?: unknown } | null)?.code
  if (typeof code !== 'string') return undefined
  const { REFUSAL_MESSAGES } = await import('./inventoryCheckRefusals.ts')
  return Object.hasOwn(REFUSAL_MESSAGES, code) ? REFUSAL_MESSAGES[code] : undefined
}
function isStaleConflict(cause: unknown) {
  const { status, code } = (cause ?? {}) as { status?: unknown; code?: unknown }
  return status === 409 && code !== 'inventory_check_owner_required'
}
/** What the list holds for one picked or counted product until Submit: the row's own fields plus the name and the stock the person saw. */
type SubmissionLine = { productId: number; countedQuantity: number; seenQuantity: number | null; checked: boolean; note?: string; stock_reason?: string; lots?: SubmissionLotLine['lots'] }
type DraftEntry = CountDraftEntry
const saysOf = (draft: DraftEntry) => ({ reason: draft.reason ?? '', note: draft.note })
/** What a typed count still misses, by the server's code of it. */
const missingOf = (draft: DraftEntry | undefined) => draft ? stockKindNoteRefusal(saysOf(draft), countAsks(draft)) : null
const COUNTS_WORK_KEY = 'inventory-check:counts'
const MAX_SUBMISSION = 500
/** Choosing a grouping puts the sort back at the name order. */
const NAME_ORDER = { sortBy: 'name', sortDirection: 'asc' as const }
const initialFilters: InventoryCheckFilters = { branchId: '', stockState: '', checkState: '', checkedOn: '', brand: '', category: '', sortBy: 'name', sortDirection: 'asc', group: '' }
/** The groupings this server offered (null: it answered without any; undefined: it has not answered), kept for the tab: a branch change remounts the page. */
let knownGroupings: readonly string[] | null | undefined
/** Typing waits for a pause this long before the list is read; Enter, the camera and the scanner gun read at once. */
/** How long the sync echo of a Set made in this tab is ignored. */
const OWN_SET_ECHO_MS = 10_000
const SEARCH_PAUSE_MS = 300
// The server reads at most this many branch task boards in one request.
const TASK_BOARDS_MAX_BRANCHES = 10

/** The device search index's ranked ids for typed text, or null while the index cannot answer (the server's text search then does). */
function rankText(text: string) {
  const result = searchProductIndex(text)
  return result ? { ids: result.hits.map(hit => Number(hit.id)), total: result.hits.length } : null
}
const wiredDeps: WiredDeps = {
  readList: (params, signal) => readInventoryCheckList<WiredList>(params, signal), readOverlay: (params, signal) => readInventoryCheckOverlay(params, signal),
  peek: peekProductSearch, prime: primeProductSearch, rank: rankText,
}

const atLeast = (width: number) => typeof window.matchMedia === 'function' && window.matchMedia(`(min-width: ${width}px)`).matches
/** Where a scan puts the keyboard: a desktop lands in the row's Count box, a tablet on its tick, a phone only highlights (no keyboard pop-up). */
function scanFocusTarget(canCount: boolean): Scan['target'] {
  return atLeast(1024) ? canCount ? 'count' : 'action' : atLeast(768) ? 'action' : 'none'
}
/** A lone token with a digit in it (Latin or Khmer) is the shape of a barcode or SKU: only such a search is judged as a scan. A name typed and sent with Enter just narrows the list. */
const looksLikeCode = (query: string) => /^\S{4,}$/.test(query.trim()) && /\d/.test(foldNativeDigits(query))
/** The one checkable row a scanned code names, or null. A viewer who cannot see barcodes gets the only row the exact-code search left. */
function scanHitOf(products: readonly InventoryCheckProduct[], query: string, barcodeVisible: boolean): InventoryCheckProduct | null {
  const rows = products.filter(product => !product.is_group && product.checkable !== false)
  const hits = barcodeVisible ? rows.filter(row => isExactBarcodeHit({ barcode: row.barcode }, query) || isExactBarcodeHit({ barcode: row.sku }, query)) : rows
  return hits.length === 1 ? hits[0] : null
}

/** The product as the Set session lists it: ordinary stock in the counted branch (a count includes damaged units, Set does not). */
function fixStockCandidate(opening: FixStockOpening, branchName: string | null) {
  const { product } = opening
  const ordinary = Math.max(0, (Number(product.quantity) || 0) - (Number(product.damaged_quantity) || 0))
  return { id: product.id, name: product.name, barcode: product.barcode ?? null, brand: product.brand ?? null, unit: product.unit ?? null, image_path: product.image_path ?? null,
    stock_quantity: ordinary, branch_stock: [{ branch_id: opening.branchId, branch_name: branchName, quantity: ordinary }] }
}

/** The list draws its header row from 1024px (the `lg:` classes of InventoryCheckListRows.tsx). */
const SHEET_QUERY = '(min-width: 1024px)'
function useSheetWidth(): boolean {
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia?.(SHEET_QUERY).matches === true)
  useEffect(() => {
    const list = window.matchMedia?.(SHEET_QUERY)
    if (!list) return
    const update = () => setWide(list.matches)
    update()
    list.addEventListener?.('change', update)
    return () => list.removeEventListener?.('change', update)
  }, [])
  return wide
}

export default function InventoryChecksPage() {
  const app = useApp() as AppContextCoreValue
  const access = getInventoryCheckAccess(app.user)
  const scope = captureActorReadScope('inventoryChecks')
  const identity = captureActorWriteIdentity()
  const active = app.page === 'inventory' && app.authReady && access.canView
  const boundary = JSON.stringify([userIdentity(app.user), scope.authority, identity.owner, identity.epoch, access, active])
  const authorityFence = useRef(boundary)
  authorityFence.current = boundary
  if (!active) return access.canView ? null : <app.AccessDenied />
  return <InventorySelection key={boundary} boundary={boundary} access={access} isCurrent={() => authorityFence.current === boundary} />
}

function userIdentity(user: { id?: unknown } | null) { return String(user?.id ?? '') }

/** The one active branch, read from the branch list (a few rows) -- or null when there are several, none, or this account may not read the list (then the page asks as before). */
async function readSoleBranch(): Promise<Branch | null> {
  try {
    const { getBranches } = await import('../../api/branchTransport.ts')
    const sole = soleActiveBranch(await getBranches() as Array<{ id?: unknown; name?: unknown; is_active?: unknown }>)
    const id = Number(sole?.id)
    return sole && Number.isSafeInteger(id) && id > 0 ? { id, name: String(sole.name ?? '') } : null
  } catch { return null }
}

/** The active branches, read once for the Tasks board (which makes no list read, so it holds no branch list of its own); null when the read failed (the board then says so and offers Retry). */
async function readActiveBranches(): Promise<Branch[] | null> {
  try {
    const { getBranches } = await import('../../api/branchTransport.ts')
    const list = activeBranchRows(await getBranches() as Array<{ id?: unknown; name?: unknown; is_active?: unknown }>).flatMap(row => {
      const id = Number(row.id)
      return Number.isSafeInteger(id) && id > 0 ? [{ id, name: String(row.name ?? '') }] : []
    })
    return list
  } catch { return null }
}

/** The Tasks board as it was last looked at, so leaving a task or a count puts the person back where they were. */
type BoardView = { branchId: string; look?: string; branches: Branch[]; states: string; mine: boolean; range: DateTimeRange; closedPage: number }

function InventorySelection({ boundary, access, isCurrent }: { boundary: string; access: InventoryCheckAccess; isCurrent: () => boolean }) {
  // A record Review & Logs asked for opens on its own branch.
  const [selection, setSelection] = useState<Selection>(() => ({ branchId: wantedCountOpen()?.branchId ?? '', sessionId: '' }))
  // Each ask draws the board anew.
  const [asks, setAsks] = useState(0)
  const selected = useRef(selection)
  selected.current = selection
  // The device-draft keys a screen of this page has held: moving inside the page (a task, Back, a branch) remounts the screen, and a draft it reads again is the person's own work, not a restore.
  const heldDrafts = useRef(new Set<string>())
  const boardView = useRef<BoardView | null>(null)
  // A new branch choice draws the page again: the chip that had the focus gets it back.
  const chipFocus = useRef(false)
  const changeSelection = (next: Selection) => {
    const chip = document.querySelector('[data-branch-pick="chip"]')
    if (chip && chip.contains(document.activeElement)) chipFocus.current = true
    // The branch list the Tasks board found travels with the selection: Back, a task and a branch choice never read it again.
    const value = next.knownBranches || !selected.current.knownBranches ? next : { ...next, knownBranches: selected.current.knownBranches }
    if (selected.current.branchId === value.branchId && selected.current.sessionId === value.sessionId && (selected.current.taskId ?? '') === (value.taskId ?? '') && (selected.current.look ?? '') === (value.look ?? '')) return
    selected.current = value; setSelection(value)
  }
  // "Open" on Review & Logs names a record of the Tasks board: the board is shown on that record's branch with every date and everyone's, whatever it was left on, so nothing hides it.
  useEffect(() => onCountOpenAsked(() => {
    boardView.current = null
    changeSelection({ branchId: wantedCountOpen()?.branchId ?? '', sessionId: '' })
    setAsks(count => count + 1)
  }), [])
  return <InventoryWorkspace key={`${asks}:${selection.branchId}:${selection.sessionId}:${selection.taskId ?? ''}:${selection.look ?? ''}`}boundary={boundary} access={access} selection={selection} onSelect={changeSelection} boardView={boardView} chipFocus={chipFocus} heldDrafts={heldDrafts.current} isCurrent={() => isCurrent() && selected.current === selection} />
}

/** One icon-only action: the translated name is both its tooltip and its accessible name. */
function IconAction({ label, onClick, disabled = false, pressed, touch = false, children }: { label: string; onClick: () => void; disabled?: boolean; pressed?: boolean; /** A 44 px target on a phone (the app's 40 px from lg). */ touch?: boolean; children: ReactNode }) {
  return <button type="button" className={`${toolbarIconButtonClassName} disabled:opacity-50 ${touch ? '!h-11 !w-11 lg:!h-10 lg:!w-10 ' : ''}${pressed ? '!bg-slate-800 !text-white dark:!bg-slate-200 dark:!text-slate-900' : ''}`} aria-label={label} title={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>{children}</button>
}

/** A small amber row badge whose explanation lives behind its own InfoHint. */
function RowBadge({ text, hint }: { text: string; hint: string }) {
  return <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-50 px-1.5 text-[10px] font-semibold leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">{text}<InfoHint text={hint} label={hint} triggerClassName="inline-flex h-4 w-4 items-center justify-center rounded-full text-amber-700 dark:text-amber-300" /></span>
}

function ListSkeleton({ loadingText }: { loadingText: string }) {
  return <ul className="min-w-0 divide-y" aria-busy="true" data-inventory-check-skeleton>
    <li className="sr-only" role="status" data-inventory-check-loading>{loadingText}</li>
    {[0, 1, 2, 3, 4].map(row => <li key={row} className="flex items-start gap-2 py-2" aria-hidden="true">
      <div className="h-10 w-10 shrink-0 animate-pulse rounded-lg bg-gray-200 dark:bg-zinc-700" />
      <div className="min-w-0 flex-1 space-y-1.5"><div className="h-3 w-2/3 animate-pulse rounded bg-gray-200 dark:bg-zinc-700" /><div className="h-3 w-1/2 animate-pulse rounded bg-gray-100 dark:bg-zinc-800" /></div>
    </li>)}
  </ul>
}

function InventoryWorkspace({ boundary, access, selection, onSelect, boardView, chipFocus, heldDrafts, isCurrent }: { boundary: string; access: InventoryCheckAccess; selection: Selection; onSelect: (selection: Selection) => void; boardView: MutableRefObject<BoardView | null>; chipFocus: MutableRefObject<boolean>; heldDrafts: Set<string>; isCurrent: () => boolean }) {
  const { t, user, canWriteToServer, navigateTo, notify } = useApp() as AppContextCoreValue
  const { formatPrice, exchangeRate, fmtUSD, fmtKHR } = useApp() as AppContextCoreValue
  const { branchId, sessionId } = selection
  const taskId = selection.taskId ?? ''
  const bootstrapIntent = selection.bootstrapIntent
  const tr = (key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }
  // The text key for an answer with outcome 'unknown'. A write that committed but whose cache version could not be advanced says so (saved, retry or refresh). This page then owns that
  // message, so it claims the problem's presentation: the app-wide "Write result is unknown" banner would contradict it. Claims end when the page closes.
  const savedRefreshClaims = useRef<Array<() => void>>([])
  useEffect(() => () => { savedRefreshClaims.current.forEach(release => release()); savedRefreshClaims.current = [] }, [])
  const unknownSaveKey = (cause: unknown): string => {
    const problem = (cause ?? {}) as { code?: unknown; syncErrorId?: unknown; syncErrorChannel?: unknown }
    if (problem.code !== 'inventory_check_saved_refresh') return 'inventory_check_save_unknown'
    if (typeof problem.syncErrorId === 'string' && typeof problem.syncErrorChannel === 'string') {
      savedRefreshClaims.current.push(claimSyncProblemPresentation({ actorId: userIdentity(user), requestId: problem.syncErrorId, problem: { errorId: problem.syncErrorId, channel: problem.syncErrorChannel, code: problem.code } }))
    }
    return 'inventory_check_saved_refresh'
  }
  const unknownSaveText = (cause: unknown): string => { const key = unknownSaveKey(cause); return tr(key, unknownSaveFallback(key)) }
  const compact = useIsCompactViewport()
  const sheetWidth = useSheetWidth()
  // Tasks: for someone who may pick them up or issue them, and until this tab learned the list switch is off (GET /tasks answered 404).
  const tasksAllowed = access.canView &&!inventoryCheckTasksOff(boundary)
  // The Tasks page lists the counts too, so there is no separate "Count sessions". The older list (ic_wired off, where GET /tasks answers 404) keeps its own.
  const oneList = tasksAllowed && wiredMode() !== 'old'
  const [hubSection, setSection] = useHubSection<Section>('inventory', () => 'products', ['products', 'sessions', ...(tasksAllowed ? ['tasks'] : [])], navigateTo)
  // An old link or a remembered page lands on the one list; the address follows once the board has answered.
  const section: Section = hubSection === 'sessions' && oneList ? 'tasks' : hubSection
  const taskBoard = section === 'tasks' && !taskId
  const taskView = section === 'tasks' && !!taskId
  // Leaving the Tasks section by a section chip or by the hardware Back button leaves the task: while it stayed selected this screen kept the task's saved-counts key (fixed when it mounted), so counts typed on the
  // plain list were read from and written under the task. Only a move away from Tasks while mounted counts: a task opened from Count sessions mounts with the section still arriving.
  const lastSection = useRef(section)
  useEffect(() => {
    const was = lastSection.current
    lastSection.current = section
    if (was === 'tasks' && section !== 'tasks' && taskId) onSelect({ branchId, sessionId: '', taskId: '' })
  }, [section])
  const [sessionRange, setSessionRange] = useState<DateTimeRange>(() => boardView.current?.range ?? statsPresetRange('all'))
  const [sessionFilters, setSessionFilters] = useState<SessionListFilters>(() => boardView.current?.mine ? { ...initialSessionFilters, mine: true } : initialSessionFilters)
  // `query` is what the box shows; `appliedQuery` is what the server was asked. Typing moves the first and the list follows after a pause.
  const [query, setQuery] = useState(bootstrapIntent?.query ?? '')
  const [appliedQuery, setAppliedQuery] = useState(bootstrapIntent?.query ?? '')
  const [scan, setScan] = useState<Scan | null>(null)
  const scanSeq = useRef(0)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const [searchFocus, setSearchFocus] = useState(0)
  const [gunScan, setGunScan] = useState<{ code: string; token: number; origin: ScanOrigin } | null>(null)
  // What the list shows: the branch being counted, or the several chosen for looking.
  const [filters, setFilters] = useState<InventoryCheckFilters>({ ...(bootstrapIntent?.filters ?? initialFilters), branchId: selection.look || branchId })
  const [pagination, setPagination] = useState<{ section: Section; page: number }>(bootstrapIntent?.pagination ?? { section, page: 1 })
  const page = pagination.section === section ? pagination.page : 1
  const setPage = (value: number) => setPagination({ section, page: value })
  const [pageSize, setPageSize] = useState(bootstrapIntent?.pageSize ?? 20)
  const [refresh, setRefresh] = useState(0)
  const [sessionReload, setSessionReload] = useState(0)
  const [data, setData] = useState<ProductsResult | null>(null)
  // Collapsed groups (`by:key`): kept across page steps, cleared when a filter, the branch or the grouping changes. Collapsing reads nothing.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  // The scope (everything but the page) whose check counts and filter options `data` holds: a page step inside it asks the server to skip them -- but only a server
  // whose last answer was the check-status list (ic_simple), which is also what `productsServer` records: the older list has no counts to skip and refuses the key.
  const summaryScope = useRef('')
  const productsServer = useRef<ProductsServer>('unknown')
  // ic_wired: the raw answers behind `data` (rebuilt into rows after a by-id refresh), what the screen already learned, the open answer handed through a remount, and the visible ids another device changed.
  const wiredRaw = useRef<WiredRaw | null>(null)
  const wiredKnown = useRef<{ branches?: Branch[]; extras?: WiredExtras } | null>(bootstrapIntent?.wired ? { branches: bootstrapIntent.wired.branches, extras: bootstrapIntent.wired.extras } : null)
  const wiredSeed = useRef<WiredSeed | null>(bootstrapIntent?.wired ?? null)
  // The branches are known once an answer (or the branch list) has said them: a page step or a tab change never asks for them again.
  const branchesKnown = useRef(!!bootstrapIntent)
  const [changedIds, setChangedIds] = useState<number[]>([])
  // Rows whose received dates were read (GET /lots) after the last change elsewhere: those are current, so they are not read again. A new change event takes the row out.
  const lotsReadSince = useRef(new Set<number>())
  const [session, setSession] = useState<InventoryCheckSession | null>(null)
  const [items, setItems] = useState<InventoryCheckSessionItem[]>([])
  const [approval, setApproval] = useState<InventoryCheckApproval | null>(null)
  const [sessions, setSessions] = useState<{ items: InventoryCheckSession[]; total: number; approvals?: boolean; count_approval?: boolean } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [sessionError, setSessionError] = useState('')
  const [writeError, setWriteError] = useState('')
  // The state choice of the Tasks list, a comma list ('' is All).
  const [taskStates, setTaskStates] = useState(() => boardView.current?.states ?? '')
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  // The claim lasts only while this page still shows its saved-refresh message (a retry that succeeds, a new write or a dismissal clears it): after that a later unknown-outcome write is the app-wide banner's again.
  useEffect(() => {
    if (!savedRefreshClaims.current.length) return
    const message = tr('inventory_check_saved_refresh', 'Saved. Retry to finish, or refresh the page.')
    if (writeError === message || Object.values(rowErrors).includes(message)) return
    savedRefreshClaims.current.forEach(release => release()); savedRefreshClaims.current = []
  }, [writeError, rowErrors])
  const [busy, setBusy] = useState(false)
  const [savingId, setSavingId] = useState<number | null>(null)
  const [editingRows, setEditingRows] = useState<Record<string, boolean>>({})
  const onEditingChange = useCallback((productId: number | string, editing: boolean) => {
    const id = String(productId)
    setEditingRows(previous => {
      if ((previous[id] === true) === editing) return previous
      if (editing) return { ...previous, [id]: true }
      const next = { ...previous }; delete next[id]; return next
    })
  }, [])
  const [detail, setDetail] = useState<InventoryCheckProduct | null>(null)
  // The one window of a product: opened from its row, or from its count box (the cursor then starts in the count).
  const [countFocus, setCountFocus] = useState(false)
  // What the page already said before the window opened belongs to another product: the window shows only what comes after.
  const errorNow = useRef(''); errorNow.current = writeError
  const [errorBefore, setErrorBefore] = useState('')
  useEffect(() => { if (!writeError) setErrorBefore('') }, [writeError])
  const openDetail = useCallback((product: InventoryCheckProduct) => { setCountFocus(false); setErrorBefore(errorNow.current); setDetailsId(''); setDetail(product) }, [])
  const openCount = useCallback((product: InventoryCheckProduct) => { setCountFocus(true); setErrorBefore(errorNow.current); setDetailsId(''); setDetail(product) }, [])
  const [advanceRequest, setAdvanceRequest] = useState<{ id: InventoryCheckProduct['id']; token: number }>()
  const [fixStock, setFixStock] = useState<FixStockOpening | null>(null)
  // Adjust stock from the product window: the product as the server has it now, and the branch of the list.
  const [adjusting, setAdjusting] = useState<{ product: Record<string, unknown> & { id: number; name: string }; branchId: number | null } | null>(null)
  const adjustAsked = useRef(false)
  const [costFor, setCostFor] = useState<InventoryCheckProduct | null>(null)
  // Products a direct Set changed in this visit: their rows stay highlighted until the list is read again.
  const [changedHere, setChangedHere] = useState<ReadonlySet<number>>(() => new Set())
  const markSetHere = (id: number) => setChangedHere(previous => new Set(previous).add(id))
  const [historyPage, setHistoryPage] = useState<number | null>(null)
  const [historyReload, setHistoryReload] = useState(0)
  const [history, setHistory] = useState<InventoryCheckHistoryResult | null>(null)
  const [historyError, setHistoryError] = useState('')
  const mounted = useRef(true)
  const inFlight = useRef(false)
  const ownSets = useRef(new Map<number, number>())
  // While this tab may be writing stock, the socket's word of its own write can arrive before the write's answer: what is heard is held until it is known which ids were ours.
  const heldEchoes = useRef<Set<number> | null>(null)
  const holdEchoes = () => { heldEchoes.current ??= new Set() }
  // What was not ours is another device's change, and is said now.
  const releaseEchoes = () => {
    const heard = [...heldEchoes.current ?? []]
    heldEchoes.current = null
    if (heard.length) setChangedIds(previous => [...previous, ...heard.filter(id => !previous.includes(id))])
  }
  const checkStateRetried = useRef(false)
  const checkedOnRetried = useRef(false)
  const attempts = useRef(new Map<number, Attempt>())
  const createAttempt = useRef<{ title: string; productIds: number[]; scope: QueryParams; requestId: string } | null>(null)
  const lifecycleAttempt = useRef<{ action: 'close' | 'resume'; revision: number; requestId: string } | null>(null)
  // Products whose count by received date left a stocked date out, found by Submit before any request was sent (the rows say which dates).
  const [uncounted, setUncounted] = useState<ReadonlySet<string>>(() => new Set())
  // Products whose reason or note was found missing, and how often: the first gap takes the cursor each time.
  const [needReason, setNeedReason] = useState<ReadonlyMap<string, number>>(new Map())
  const markMissing = (ids: readonly string[]) => setNeedReason(previous => new Map(ids.map(id => [id, (previous.get(id) ?? 0) + 1])))
  // The owner's way to count: what has been picked and typed on the list, held here (in memory only) until it is submitted. Keyed by product id,
  // so it survives paging and filtering; the snapshot (name, stock seen) is what the review and the server's "marked checked" test read.
  // The counts typed are also kept on this device: one key per user, branch and task (or the plain list), frozen for this mount (an account or server switch leaves a draft with its owner).
  // With no branch chosen nothing can be counted, so nothing is kept. A viewer who may not count here (or work tasks, in a task view) neither restores nor writes.
  const { authority: draftAuthority } = useFrozenDraftAuthority(branchId && access.canCheck && (!taskId || access.canWorkTasks) ? countDraftBaseKey(branchId, taskId) : null)
  // "Counts restored from this device" is said only when this screen found a draft this page had not held (the page was just opened); a screen reached from inside the page says nothing.
  const [realRestore] = useState(() => !!draftAuthority && !heldDrafts.has(draftAuthority.draftKey))
  const [restored] = useState(() => {
    if (!draftAuthority || !isDraftAuthorityCurrent(draftAuthority)) return null
    const stored = readWorkDraft<unknown>(draftAuthority.draftKey)
    return stored ? parseCountDraft(stored.data) : null
  })
  const [drafts, setDrafts] = useState<Record<string, DraftEntry>>(() => restored?.entries ?? {})
  const draftsRef = useRef(drafts)
  draftsRef.current = drafts
  // `left`: how many products the cap kept back for the next Submit (they stay on the page as drafts). `taskId`: the task the count is for, part of the request's identity.
  const submitAttempt = useRef<{ requestId: string; lines: SubmissionLine[]; left: number; taskId?: string } | null>(restored?.pending ? { requestId: restored.pending.requestId, lines: restored.pending.lines as SubmissionLine[], left: restored.pending.left, ...(restored.pending.taskId ? { taskId: restored.pending.taskId } : {}) } : null)
  const [draftTick, setDraftTick] = useState(0)
  // Issue mode (picking products for a count task): the picks are in memory only (a pick is not typed work).
  const [issuing, setIssuing] = useState(false)
  const [picks, setPicks] = useState<ReadonlySet<number>>(() => new Set())
  const issueIntent = useRef(false)
  const [taskBranches, setTaskBranches] = useState<Branch[] | null>(() => selection.knownBranches ?? null)
  // The branch list of a cold Tasks open can fail to load: the board says so with a Retry, never "Choose a branch first." with nothing to choose.
  const [taskBranchesFailed, setTaskBranchesFailed] = useState(false)
  const [taskBranchesTry, setTaskBranchesTry] = useState(0)
  const taskClosedBySelf = useRef(false)
  const [detailsId, setDetailsId] = useState('')
  // The sheet of a count listed with the tasks, and the count whose history is asked for from it.
  const [countId, setCountId] = useState('')
  // The record Review & Logs asked for (utils/countOpenRequest.ts): its sheet shows once the board has read it. It stays
  // asked until the sheet is closed, since the board draws itself again when its branch is found.
  useEffect(() => {
    if (sessionId || taskId) return
    const show = () => {
      const wanted = wantedCountOpen()
      if (!wanted) return
      setDetailsId(wanted.kind === 'task' ? wanted.id : '')
      setCountId(wanted.kind === 'count' ? wanted.id : '')
    }
    show()
    return onCountOpenAsked(show)
  }, [])
  const [historyTarget, setHistoryTarget] = useState('')
  const [writeScope] = useState(() => captureInventoryCheckWriteScope({ branchId, sessionId, epoch: 0 }, () => mounted.current && isCurrent()))
  const current = () => mounted.current && isCurrent() && isActorReadScopeCurrent(writeScope.readScope, false) && isActorWriteIdentityCurrent(writeScope.writeIdentity)
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  const { askSetCauses, setCausesDialog } = useSetCausesDialog((key, fallback = key) => { const value = t(key); return value && value !== key ? value : fallback })
  const { askRecount, recountDialog } = useRecountDialog((key, fallback = key) => { const value = t(key); return value && value !== key ? value : fallback })
  // The Tasks board looks at All branches until one is chosen (A240); several are for looking only. The server reads at most this many boards at once.
  const boardBranches = data?.branches?.length ? data.branches : taskBranches ?? []
  const boardWord = branchId || (selection.look && selection.look.split(',').length <= TASK_BOARDS_MAX_BRANCHES ? selection.look : '') || (boardBranches.length > 1 && boardBranches.length <= TASK_BOARDS_MAX_BRANCHES ? boardBranches.map(branch => branch.id).sort((a, b) => a - b).join(',') : '')
  const severalBoards = boardWord.includes(',')
  const listScope = useMemo(() => ({ ...(sessionRange.startDate ? { startDate: sessionRange.startDate } : {}), ...(sessionRange.endDate ? { endDate: sessionRange.endDate } : {}), ...(sessionFilters.mine ? { mine: 1 as const } : {}) }),
    [sessionRange.startDate, sessionRange.endDate, sessionFilters.mine])
  const tasks = useInventoryCheckTasks({ boundary, branchId: taskId ? branchId : boardWord, scope: taskId ? undefined : listScope, firstClosedPage: !taskId && boardView.current?.branchId === branchId && (boardView.current.look ?? '') === (selection.look ?? '') ? boardView.current.closedPage : undefined, enabled: section === 'tasks',taskId, writeScope, current, t, tr, askToConfirm, unknownSaveKey, canWriteToServer })
  useEffect(() => { if (hubSection === 'sessions' && oneList && tasks.answered && !tasks.off) setSection('tasks') }, [hubSection, oneList, tasks.answered, tasks.off])
  // The counts made outside a task, read once the board of this branch has answered and again when it changes or the page is refreshed. Their closed pages follow the board's.
  const answeredWord = tasks.board ? (tasks.board.branchIds ? [...tasks.board.branchIds].sort((a, b) => a - b).join(',') : String(tasks.board.branchId)) : ''
  // All branches, and the one active branch of a shop that has no other to choose, ask for the counts of every branch: one disabled since would never be listed, or approved, otherwise (M3).
  const everyBranch = !selection.look && (!branchId || (boardBranches.length === 1 && String(boardBranches[0].id) === branchId))
  const outsideWord = taskBoard && boardWord && answeredWord === boardWord ? everyBranch ? 'all' : boardWord : ''
  const outside = useInventoryCheckOutsideCounts(boundary, outsideWord, tasks.closedPage, `${refresh}:${tasks.board?.version ?? ''}`, tasks.answered, listScope)
  const activeCountBranch = (count: Pick<InventoryCheckSession, 'branch_id'>) => boardBranches.find(branch => branch.id === Number(count.branch_id))
  /** The name a count's row carries: several branches name every row; a branch that is no longer active is always named, as such. */
  const countBranchName = (count: InventoryCheckSession): string | undefined => {
    const active = activeCountBranch(count)
    if (active) return severalBoards ? active.name : undefined
    return boardBranches.length && count.branch_name ? `${count.branch_name} (${tr('inactive', 'Inactive')})` : undefined
  }
  useEffect(() => {
    if (taskBoard) boardView.current = { branchId, look: selection.look, branches: boardBranches, states: taskStates, mine: sessionFilters.mine, range: sessionRange, closedPage: tasks.closedPage }
  }, [taskBoard, branchId, selection.look, boardBranches, taskStates, sessionFilters.mine, sessionRange, tasks.closedPage])
  useEffect(() => {
    if (!chipFocus.current) return
    const button = document.querySelector('[data-branch-pick="chip"]')?.querySelector('button')
    if (button) { button.focus(); chipFocus.current = false }
  })
  // Back to the board from a task or a count.
  const toBoard = () => {
    const kept = boardView.current
    onSelect({ branchId: kept ? kept.branchId : branchId, sessionId: '', taskId: '', ...(kept?.look ? { look: kept.look } : {}), ...(kept?.branches.length ? { knownBranches: kept.branches } : {}) })
  }
  const { group: groupChoice, ...listFilters } = filters
  // The date chips filter the product list only: inside a session and inside a task the date is not part of the question.
  const params: QueryParams = { ...listFilters, query: appliedQuery, page, pageSize, sessionId, checkState: filters.checkState, checkedOn: !sessionId && section === 'products' ? filters.checkedOn : '', ...(taskView ? { taskId } : {}) }
  // While a search is typed (or a code is scanned into the box) no grouping is asked for, on both servers: the answer is the flat list, from the device search index and the Products store on the wired path
  // (no extra read), and a family's date or header count can never be computed over fewer rows than the page shows. The grouping returns, with the same collapse rules, once the search is cleared.
  const groupWire = !sessionId && section !== 'sessions' && !appliedQuery.trim() ? groupToAsk(groupChoice, knownGroupings) : null
  const sessionParams: QueryParams = { branchId, page, pageSize, ...(sessionFilters.status ? { status: sessionFilters.status } : {}), ...(sessionFilters.mine ? { mine: 1 } : {}), ...(sessionFilters.waiting && sessions?.approvals ? { approval: 'pending' as const } : {}), ...(sessionRange.startDate ? { startDate: sessionRange.startDate } : {}), ...(sessionRange.endDate ? { endDate: sessionRange.endDate } : {}) }
  // scopeKey identifies WHAT is listed (filters, page, section); requestKey also changes on every refresh bump.
  // Rows stay fresh for as long as the listed scope is the loaded one, so a refresh of the same scope (the Refresh button,
  // Close/Resume or a conflict) reloads in the background while the existing rows stay mounted. A saved tick reloads nothing.
  const scopeKey = JSON.stringify([section === 'sessions' ? sessionParams : params, section, groupWire])
  const requestKey = JSON.stringify([section === 'sessions' ? sessionParams : params, section, refresh, groupWire])
  const queryFence = useRef(requestKey)
  queryFence.current = requestKey
  const [loadedKey, setLoadedKey] = useState('')
  // The session loads on its own clock: only when it is chosen or reloaded, never because the search or a filter changed.
  const [sessionLoadedFor, setSessionLoadedFor] = useState('')
  const fresh = loadedKey === scopeKey && (section === 'sessions' || !sessionId || sessionLoadedFor === sessionId)
  const reloadAll = () => { setRefresh(value => value + 1); setSessionReload(value => value + 1) }
  // The server's own verdict (can_edit) can only narrow what this account's role and ownership allow here.
  const canEdit = access.canCheck && !!session && session.can_edit !== false && (isAdminControlUser(user) || Number(session.created_by) === Number(user?.id))
  const canViewCounts = access.fields.stock || (!!session && Number(session.created_by) === Number(user?.id))
  const canViewInventory = effectivePermissions(user).can('inventory', 'view')
  const savedReasons = useSavedStockReasons('adjust', canViewInventory)
  const priceText = typeof formatPrice === 'function' ? formatPrice : (usd: unknown) => `$${(Math.round(Number(usd || 0) * 100) / 100).toFixed(2)}`
  const wiredAccess: WiredAccess = { stock: access.fields.stock, barcode: access.fields.barcode, received: access.fields.received }

  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  // Once the list is on screen the two float chunks are fetched in the background (idle), so the first tap on a product or on History finds its code already loaded.
  useEffect(() => {
    if (!fresh) return
    const idle = (globalThis as { requestIdleCallback?: (run: () => void) => number; cancelIdleCallback?: (id: number) => void })
    const start = () => { void loadDetailFloat().catch(() => null); void loadHistoryFloat().catch(() => null) }
    if (idle.requestIdleCallback) { const id = idle.requestIdleCallback(start); return () => idle.cancelIdleCallback?.(id) }
    const timer = setTimeout(start, 1500)
    return () => clearTimeout(timer)
  }, [fresh])
  const groupScope = JSON.stringify([filters, appliedQuery])
  useEffect(() => { setCollapsed(previous => previous.size ? new Set() : previous) }, [groupScope])
  const toggleGroup = useCallback((id: string) => setCollapsed(previous => { const next = new Set(previous); if (!next.delete(id)) next.add(id); return next }), [])
  const hasDrafts = Object.keys(drafts).length > 0
  const draftsRevision = useRef(0)
  const savedRevision = useRef(0)
  // Autosave: the typed counts (and a frozen Submit awaiting its answer) go to this device after a pause, on hiding the app and on leaving this view. Nothing is sent to the server.
  useEffect(() => {
    draftsRevision.current += 1
    if (!draftAuthority || !isDraftAuthorityCurrent(draftAuthority)) return
    const data = serializeCountDraft(drafts, submitAttempt.current)
    if (data) scheduleWorkDraftWrite(draftAuthority.draftKey, data)
    else clearWorkDraft(draftAuthority.draftKey)
  }, [drafts, draftTick])
  useEffect(() => () => { if (draftAuthority) { heldDrafts.add(draftAuthority.draftKey); flushPendingWorkDraft(draftAuthority.draftKey) } }, [])
  useEffect(() => {
    if (!hasDrafts) return
    return registerDirtyWork({ key: COUNTS_WORK_KEY, pageId: 'inventory', label: tr('inventory_check_counts_in_progress', 'Counts not submitted'),
      isDirty: () => Object.keys(draftsRef.current).length > 0 && savedRevision.current !== draftsRevision.current,
      // Save & Leave: the device copy is written now (synchronously), so the guard sees nothing left dirty and navigation goes on.
      save: () => {
        const data = draftAuthority && isDraftAuthorityCurrent(draftAuthority) ? serializeCountDraft(draftsRef.current, submitAttempt.current) : null
        if (!draftAuthority || !data) return false
        writeWorkDraft(draftAuthority.draftKey, data)
        savedRevision.current = draftsRevision.current
        notify(tr('inventory_check_draft_saved', 'Draft saved on this device'), 'success')
        return true
      },
      discard: () => { submitAttempt.current = null; setDrafts({}); if (draftAuthority) clearWorkDraft(draftAuthority.draftKey) } })
  }, [hasDrafts])
  useEffect(() => {
    const id = historyTarget || sessionId
    if (historyPage === null || !id) return
    const abort = new AbortController()
    let live = true
    setHistory(null); setHistoryError('')
    void readInventoryCheckHistory<InventoryCheckHistoryResult>(id, { page: historyPage, pageSize: 20 }, abort.signal).then(result => {
      if (live && current()) setHistory(result)
    }).catch(() => { if (live && current()) setHistoryError(tr('inventory_check_load_failed', 'Inventory not loaded. Try again.')) })
    return () => { live = false; abort.abort() }
  }, [historyPage, sessionId, historyTarget, historyReload])
  useEffect(() => {
    const abort = new AbortController()
    let live = true
    const publish = () => live && !abort.signal.aborted && current() && queryFence.current === requestKey
    const backgroundReload = loadedKey === scopeKey
    if (!backgroundReload) { setLoading(true); setDetail(null) }
    setError('')
    // A grouping is asked for until an answer has said the server has none; it defines the order, so no sort goes with it.
    const asked = groupWire && knownGroupings !== null ? groupedParams(params, groupWire) : params
    // The grouped list's chunk is fetched while the first grouped answer is on its way, and the answer is published only once both are in: the first paint is grouped, never flat and then regrouped.
    // A chunk that cannot be fetched does not hold the answer back (the list then draws through its Suspense fallback and lazyRetry's own recovery).
    const groupChunk: Promise<unknown> | null = asked.groupBy && !groupedListLoaded() ? loadGroupedList().catch(() => null) : null
    const chunkIn = async (grouped: unknown) => { if (grouped && groupChunk) await groupChunk }
    async function load() {
      try {
        // The Tasks board is its own read (useInventoryCheckTasks), never the product list.
        if (taskBoard) return
        if (section === 'sessions') {
          const result = await readInventoryCheckSessions(sessionParams, abort.signal)
          if (publish()) { setSessions(result); setLoadedKey(scopeKey) }
        } else {
          const stepScope = JSON.stringify([{ ...params, page: undefined }, section, refresh])
          // ic_wired: the Products rows plus the overlay. Only the products list of one branch or all branches: a session's own list and the all-branches Issues view keep today's path.
          if (!sessionId && wiredMode() !== 'old' && ((!params.checkState && !params.checkedOn) || params.branchId)) {
            const epoch = currentDataEpoch()
            const seed = wiredSeed.current
            wiredSeed.current = null
            try {
              const result = await loadWired({ params: { ...asked, branchId: params.branchId },known: wiredKnown.current, seed: seed?.list ?? null, skipSummary: taskView || summaryScope.current === stepScope, bypassStore: refresh > 0, access: wiredAccess, deps: wiredDeps, signal: abort.signal })
              await chunkIn(result.raw.list.grouping)
              if (!publish()) return
              // The data epoch moved while this was in flight: the answer belongs to the old epoch, so it is dropped and the screen reads again.
              if (currentDataEpoch() !== epoch) { setRefresh(value => value + 1); return }
              rememberWiredMode('wired')
              checkStateRetried.current = false; checkedOnRetried.current = false
              const { raw } = result
              knownGroupings = raw.extras.capabilities?.groupings?.length ? raw.extras.capabilities.groupings : null
              wiredRaw.current = raw
              wiredKnown.current = { branches: raw.branches, extras: raw.extras }
              if (!branchId && raw.branches.length === 1) {
                onSelect({ branchId: String(raw.branches[0].id), sessionId: '', bootstrapIntent: { query, filters: { ...filters }, pagination: { ...pagination }, pageSize, wired: { list: raw.list, branches: raw.branches, extras: raw.extras } } })
                return
              }
              if (raw.extras.summary) summaryScope.current = stepScope
              setChangedIds([]); lotsReadSince.current.clear(); setChangedHere(new Set())
              setData(previous => wiredResult(raw, previous))
              setLoadedKey(scopeKey)
              return
            } catch (cause) {
              if (!(cause instanceof NotWired)) throw cause
              // The switch is off (or the server is older): this tab keeps today's list, from here on without asking /list again.
              if (!publish()) return
              rememberWiredMode('old')
            }
          }
          // A task is counted from the wired list only: the older list has no tasks, and must never be sent a taskId.
          if (taskView) throw new Error('A task is counted from the wired list.')
          // The sole-branch chip rule: with one active branch the branch is chosen BEFORE the first list read, so an open is ONE read (it used to read every branch, then read again with the sole one).
          // This covers the older list, and the all-branches Issues view that the wired list cannot answer without a branch; a list that cannot say it (no branch access) is asked as before.
          if (!branchId && !sessionId && !branchesKnown.current && !wiredKnown.current?.branches) {
            branchesKnown.current = true
            const sole = await readSoleBranch()
            if (!publish()) return
            if (sole) { onSelect({ branchId: String(sole.id), sessionId: '', bootstrapIntent: { query, filters: { ...filters }, pagination: { ...pagination }, pageSize } }); return }
          }
          // The switch can move under an open tab (ic_simple turned on or off), and then the key this tab holds (a status filter, Issues, a skipped summary) belongs to the other list.
          // Two outcomes, both answered in the same load by asking once in the other list's words (never a third time; a second refusal is a real error):
          //  - the other list REFUSES the key (400 inventory_check_invalid_query): ask in the other list's words;
          //  - the check-status list ANSWERS a request written in the older words, which dropped a status choice the tab holds: its rows are not the filtered ones, so ask again with the status.
          let wording: ProductsServer = productsServer.current
          let products = await readInventoryCheckProducts<ProductsResult>(productsWireParams(asked, wording, summaryScope.current === stepScope), abort.signal)
            .catch(cause => {
              if ((cause as { code?: unknown } | null)?.code !== 'inventory_check_invalid_query' || abort.signal.aborted) throw cause
              summaryScope.current = ''
              wording = wording === 'old' ? 'simple' : 'old'
              return readInventoryCheckProducts<ProductsResult>(productsWireParams(params, wording, false), abort.signal)
            })
          if (products.simple === true && wording === 'old' && oldListDropsStatus(params) && !abort.signal.aborted) {
            summaryScope.current = ''
            products = await readInventoryCheckProducts<ProductsResult>(productsWireParams(params, 'simple', false), abort.signal)
          }
          await chunkIn(products.grouping)
          if (publish()) {
            // The sole branch is chosen by a remount: it remembers what the server offered. A count session's answer advertises no groupings (the server leaves them out of a
            // session's list), so only a list answer may update the learned value; otherwise Leave session would read the first list ungrouped.
            if (!sessionId) knownGroupings = products.simple === true && products.capabilities?.groupings?.length ? products.capabilities.groupings : null
            if (!branchId && !sessionId && products.branches?.length === 1) {
              onSelect({ branchId: String(products.branches[0].id), sessionId: '', bootstrapIntent: { query, filters: { ...filters }, pagination: { ...pagination }, pageSize } })
              return
            }
            productsServer.current = productsServerOf(products)
            if (products.simple !== true) summaryScope.current = ''
            else if (products.facets) summaryScope.current = stepScope
            setData(previous => products.simple && !products.facets && previous ? { ...products, summary: previous.summary, facets: previous.facets, facetsLimited: previous.facetsLimited } : products)
            setChangedHere(new Set())
            setLoadedKey(scopeKey)
            checkStateRetried.current = false; checkedOnRetried.current = false
          }
        }
      } catch (cause) {
        // Refused in both lists' words: forget which list this is, so Retry starts from the words both understand.
        if (publish() && (cause as { code?: unknown } | null)?.code === 'inventory_check_invalid_query') { productsServer.current = 'unknown'; summaryScope.current = '' }
        // A stored Category choice the grant no longer allows: back to the last checked date, once (the choice cannot return to Category without a tap).
        if (publish() && groupWire === 'category' && (cause as { code?: unknown } | null)?.code === 'inventory_check_field_hidden') {
          setFilters(previous => ({ ...previous, group: '' })); return
        }
        const refusal = cause as { code?: unknown; parameter?: unknown } | null
        // A date the server will not filter by (it refuses checkedOn with a 400 that names it, or, with too many checked products to list their dates, a 503 filter_too_large) is dropped once and the list read again,
        // exactly as a refused status is: the person lands on the list of every date, never on "unavailable" with the filter still set.
        if (publish() && filters.checkedOn && !checkedOnRetried.current
          && ((refusal?.code === 'inventory_check_invalid_query' && refusal.parameter === 'checkedOn') || refusal?.code === 'inventory_check_filter_too_large')) {
          checkedOnRetried.current = true
          setFilters(previous => ({ ...previous, checkedOn: '' })); setPage(1)
          return
        }
        // A status the server no longer offers (a switch moved under this tab, or too many checked products to filter by status) is dropped once and the list read again; a second refusal shows the load error.
        if (publish() && filters.checkState && !checkStateRetried.current
          && ((refusal?.code === 'inventory_check_invalid_query' && refusal.parameter !== 'checkedOn') || refusal?.code === 'inventory_check_filter_too_large')) {
          checkStateRetried.current = true
          setFilters(previous => ({ ...previous, checkState: '' })); setPage(1)
          return
        }
        // A task view says what the server said about the task (it no longer exists, or this account may not work tasks), in that refusal's own sentence; any other failure is the generic line.
        const taskSentence = publish() && taskView && typeof refusal?.code === 'string' && refusal.code.startsWith('inventory_check_task') ? await knownRefusal(cause) : undefined
        const pausedUntil = pausedUntilOf(cause)
        if (publish()) setError(pausedUntil ? readBudgetSentence(tr('read_budget_paused', 'Paused until {time}'), pausedUntil)
          : taskSentence ? tr(taskSentence.key, taskSentence.fallback) : tr('inventory_check_load_failed', 'Inventory not loaded. Try again.'))
      } finally { if (publish()) setLoading(false) }
    }
    void load()
    return () => { live = false; abort.abort() }
  }, [requestKey])
  useEffect(() => {
    if (!sessionId) return
    const abort = new AbortController()
    let live = true
    const publish = () => live && !abort.signal.aborted && current()
    setSessionError('')
    void readInventoryCheckSession(sessionId, abort.signal).then(selected => {
      if (publish()) { setSession(selected.item); setItems(selected.items); setApproval(selected.approval ?? null); setSessionLoadedFor(sessionId) }
    }).catch(() => { if (publish()) setSessionError(tr('inventory_check_load_failed', 'Inventory not loaded. Try again.')) })
    return () => { live = false; abort.abort() }
  }, [sessionId, sessionReload])

  // The wired answer carries no filter options (Inventory uses Products' own, one shared read): fetched once the rows are drawn, never in front of them.
  const [wiredFacets, setWiredFacets] = useState<{ brands?: string[]; categories?: string[] } | null>(null)
  const wiredNow = data?.wired === true
  useEffect(() => {
    if (!wiredNow || wiredFacets || (!access.fields.brand && !access.fields.category)) return
    let live = true
    void getProductFilters({}).then(payload => {
      const meta = payload as { brands?: unknown[]; categories?: unknown[] } | null
      const names = (list: unknown[] | undefined) => (Array.isArray(list) ? list.map(value => String(value || '').trim()).filter(Boolean) : [])
      if (live && current()) setWiredFacets({ brands: names(meta?.brands), categories: names(meta?.categories) })
    }).catch(() => {})
    return () => { live = false }
  }, [wiredNow])
  // A sync event naming a row on screen is not read: the screen says a row changed elsewhere and a tap reads it (by id).
  const wiredVisibleKey = wiredNow ? (data?.items ?? []).map(product => product.id).join(',') : ''
  useEffect(() => {
    if (!wiredVisibleKey) return
    const visible = new Set(wiredVisibleKey.split(',').map(Number))
    const onSync = (event: Event) => {
      const detail = ((event as CustomEvent).detail || {}) as { channel?: unknown; reason?: unknown; payload?: { id?: unknown } | null }
      const channel = String(detail.channel || '').split(':')[0]
      const id = Number(detail.payload?.id)
      if (detail.reason === 'cache-refresh' || (channel !== 'products' && channel !== 'inventory') || !visible.has(id)) return
      // The echo of this tab's own Set is not "changed on another device": the row already shows the writer's figures.
      const ownAt = ownSets.current.get(id)
      if (ownAt !== undefined && Date.now() - ownAt < OWN_SET_ECHO_MS) return
      lotsReadSince.current.delete(id)
      if (heldEchoes.current) heldEchoes.current.add(id)
      else setChangedIds(previous => previous.includes(id) ? previous : [...previous, id])
    }
    window.addEventListener('sync:update', onSync)
    return () => window.removeEventListener('sync:update', onSync)
  }, [wiredVisibleKey])
  // The by-id read behind the hint and behind a Set from the row: the rows and their overlay for those ids only. A late answer (another scope, authority or data epoch) is dropped.
  async function refreshChanged(rowIds: number[], options: { summary?: boolean } = {}) {
    const raw = wiredRaw.current
    if (!raw || !rowIds.length || !current()) return
    const epoch = currentDataEpoch(), key = requestKey
    try {
      const fresh = await readWiredRows(rowIds, raw.branchIds?.join(',') ?? raw.branchId, wiredDeps, wiredAccess, undefined, options)
      const latest = wiredRaw.current
      if (!latest || !current() || queryFence.current !== key || currentDataEpoch() !== epoch) return
      const next = mergeWiredRows(latest, fresh)
      wiredRaw.current = next
      setData(previous => wiredResult(next, previous))
      setChangedIds(previous => previous.filter(id => !rowIds.includes(id)))
      for (const id of rowIds) lotsReadSince.current.delete(id)
    } catch { if (current()) setWriteError(tr('inventory_check_load_failed', 'Inventory not loaded. Try again.')) }
  }

  function applyQuery(value: string, scanning: boolean) {
    setQuery(value)
    if (value !== appliedQuery) { setAppliedQuery(value); setPage(1) }
    setScan(scanning && looksLikeCode(value) ? { token: ++scanSeq.current, query: value, target: scanFocusTarget(access.fields.stock) } : null)
  }
  function typeQuery(value: string) {
    if (controlsLocked) return
    if (value === '') applyQuery('', false)
    else { setQuery(value); setScan(null) }
  }
  function submitQuery(value: string) {
    if (controlsLocked) return
    setWriteError('')
    applyQuery(value, true)
  }
  const applyQueryRef = useRef(applyQuery)
  applyQueryRef.current = applyQuery

  // A scanner gun: the hook has already cancelled the Enter and put a quantity box back as it was. The scan then does what typing the
  // code and pressing Enter does -- but only once the row's own restore has rendered, so a row left unchanged does not count as unsaved work.
  // A burst typed into a count box (origin 'field') says where the code went, as every other surface does -- once the scan is accepted:
  // a blocked scan moved nothing, and the blocked message already says so.
  useScannerWedge({ enabled: section !== 'sessions', searchRef, onScan: (code, origin) => setGunScan({ code, token: ++scanSeq.current, origin }) })
  useEffect(() => {
    if (!gunScan) return
    setGunScan(null)
    if (busy || createAttempt.current || getDirtyWork().some(work => work.pageId === 'inventory' && work.key !== COUNTS_WORK_KEY)) { setWriteError(tr('inventory_check_count_blocked_busy', 'Finish or cancel the open check first.')); return }
    setWriteError('')
    applyQuery(gunScan.code, true)
    if (gunScan.origin === 'field') notify(tr('scan_moved_to_search', 'Barcode moved to search'), 'info')
  }, [gunScan])

  // Another branch remounts the list; the typed counts are kept on this device per branch (and per task), so nothing is lost and nothing is asked.
  function changeFilters(patch: Partial<InventoryCheckFilters>) {
    if (controlsLocked) return
    if (patch.branchId !== undefined && patch.branchId !== (selection.look || branchId)) {
      const several = patch.branchId.includes(',')
      // The search, the filters and the chip stay as they were; All takes no counted day and no list of check states.
      const kept = patch.branchId ? { ...filters, ...patch } : { ...filters, ...patch, checkedOn: '', checkState: filters.checkState.includes(',') ? '' : filters.checkState }
      onSelect({ branchId: several ? '' : patch.branchId, sessionId: '', ...(several ? { look: patch.branchId } : {}), ...(branches.length ? { knownBranches: branches } : {}),
        bootstrapIntent: { query, filters: kept, pagination: { ...pagination, page: 1 }, pageSize } }); return
    }
    setFilters(previous => ({ ...previous, ...patch, ...(patch.group && patch.group !== 'none' ? NAME_ORDER : {}) })); setPage(1); setScan(null)
  }
  function changeSessionFilters(patch: Partial<SessionListFilters>) {
    if (controlsLocked) return
    setSessionFilters(previous => ({ ...previous, ...patch })); setPage(1)
  }
  // Clears search, dates and every Filters-menu choice (Sort included). A chosen branch is a selection, so clearing it re-selects "all branches".
  function clearFilters() {
    if (controlsLocked) return
    if ((branchId || selection.look) && branches.length > 1) { onSelect({ branchId: '', sessionId: '' }); return }
    if (section === 'sessions') { setSessionFilters(initialSessionFilters); setSessionRange(statsPresetRange('all')) } else {
      setFilters(previous => ({ ...initialFilters, branchId: previous.branchId }))
      setQuery(''); setAppliedQuery(''); setScan(null)
    }
    setPage(1)
  }

  async function save(productId: number | string, patch: InventoryCheckPatch, revision: number) {
    if (!current() || queryFence.current !== requestKey || !fresh || !canEdit || session?.status !== 'open' || !canWriteToServer || inFlight.current || lifecycleAttempt.current) throw new Error('Check cannot be saved in this context.')
    const id = Number(productId)
    if (items.find(item => Number(item.product_id) === id)?.current_product_available === false) throw new Error('This original session product is unavailable.')
    let attempt = attempts.current.get(id)
    if (attempt && (JSON.stringify(attempt.patch) !== JSON.stringify(patch) || attempt.revision !== revision)) throw new Error('Resolve the previous save before changing this check.')
    if (!attempt) {
      attempt = { productId: id, patch: { ...patch }, revision, sessionRevision: session.revision, requestId: createClientRequestId('inventory_check') }
      attempts.current.set(id, attempt)
    }
    inFlight.current = true; setBusy(true); setSavingId(id); setRowErrors(previous => ({ ...previous, [id]: '' }))
    try {
      const result = await saveInventoryCheckObservation(writeScope, id, attempt.patch, attempt.revision, attempt.sessionRevision, attempt.requestId)
      if (current()) {
        attempts.current.delete(id)
        setSession(result.session)
        setItems(previous => previous.map(item => Number(item.product_id) === id ? result.item : item))
        // The PATCH already answered with the saved item and session, and the rows stay where they are even under a state
        // or reason filter (no row slides away under the thumb): a tick reads neither the products nor the session again.
      }
    } catch (cause) {
      const refusal = (cause as { outcome?: string })?.outcome === 'unknown' ? undefined : await knownRefusal(cause)
      if (refusal) attempts.current.delete(id)
      // A definite conflict means the page is behind the server (revision, baseline or stock moved): reload it.
      if (current() && isStaleConflict(cause)) reloadAll()
      if (current()) setRowErrors(previous => ({ ...previous, [id]: refusal ? tr(refusal.key, refusal.fallback) : (cause as { outcome?: string })?.outcome === 'unknown' ? unknownSaveText(cause) : tr('inventory_check_save_failed', 'Check not saved. Try again.') }))
      throw cause
    } finally { inFlight.current = false; if (current()) { setBusy(false); setSavingId(null) } }
  }

  // The products a new session would hold: the checkable rows of the page on screen (unchanged membership rule).
  const countableIds = fresh && data ? [...new Set(data.items.filter(product => !product.is_group && (product as InventoryCheckProduct & { checkable?: boolean }).checkable !== false).map(product => Number(product.id)))].filter(id => Number.isSafeInteger(id) && id > 0) : []
  const branches = data?.branches?.length ? data.branches : taskBranches ?? []
  const soleBranch = branches.length === 1 ? branches[0] : null
  const branchName = branches.find(branch => String(branch.id) === (session ? String(session.branch_id) : branchId))?.name ?? null

  async function start() {
    if (!current() || !fresh || !access.canCheck || !canWriteToServer || !branchId || sessionId || !data || inFlight.current || rowEditing) return
    if (!createAttempt.current) {
      const productIds = countableIds
      if (!productIds.length || productIds.length > 500) return
      // The review shows exactly the ids that will be created; a retry after an unknown outcome reuses the frozen request below.
      const scopeText = (await import('./inventoryCheckScopeText.ts')).describeCountScope(t, { query: appliedQuery, filters, stateApplies: true })
      const confirmed = await askToConfirm({
        title: tr('inventory_check_count_review_title', 'Start a count?'),
        items: [{ label: t('products'), value: productIds.length }, { label: t('branch'), value: branchName ?? '—' }, { label: t('filters'), value: scopeText || t('none') }],
        confirmLabel: tr('inventory_check_start_page', 'Count'),
      })
      if (!confirmed || !current() || inFlight.current) return
      createAttempt.current = { title: tr('inventory_check_page_session', 'This page’s products'), productIds, scope: { ...sessionScopeParams(params), membership: 'visible_page' }, requestId: createClientRequestId('inventory_check') }
    }
    inFlight.current = true; setBusy(true); setWriteError('')
    try {
      const result = await createInventoryCheckSession(writeScope, createAttempt.current)
      if (current()) onSelect({ branchId, sessionId: result.item.id })
    } catch (cause) {
      const refusal = (cause as { outcome?: string })?.outcome === 'unknown' ? undefined : await knownRefusal(cause)
      if (refusal) createAttempt.current = null
      if (current()) setWriteError(refusal ? tr(refusal.key, refusal.fallback) : tr((cause as { outcome?: string })?.outcome === 'unknown' ? unknownSaveKey(cause) : 'inventory_check_save_failed', (cause as { outcome?: string })?.outcome === 'unknown' ? 'Save result unknown. Check the session before retrying.' : 'Check not saved. Try again.'))
    } finally { inFlight.current = false; if (current()) setBusy(false) }
  }

  async function lifecycle() {
    if (!current() || !canEdit || !canWriteToServer || !session || inFlight.current || rowEditing) return
    if (!lifecycleAttempt.current) {
      if (session.status === 'open') {
        const counts = progress
        const confirmed = await askToConfirm({
          title: tr('inventory_check_close_review_title', 'Close this count?'),
          message: sessionDisplayName(session, branchName),
          items: [
            { label: t('products'), value: counts.total }, { label: tr('inventory_check_done', 'Done'), value: counts.done },
            { label: tr('inventory_check_issue', 'Differs'), value: counts.issue }, { label: tr('inventory_check_unstarted', 'Not started'), value: counts.unstarted },
          ],
          confirmLabel: tr('inventory_check_close_session', 'Close session'),
        })
        if (!confirmed || !current() || inFlight.current) return
      }
      lifecycleAttempt.current = { action: session.status === 'open' ? 'close' : 'resume', revision: session.revision, requestId: createClientRequestId('inventory_check') }
    }
    const attempt = lifecycleAttempt.current
    inFlight.current = true; setBusy(true); setWriteError('')
    try {
      const result = await changeInventoryCheckSession(writeScope, attempt.action, attempt.revision, attempt.requestId)
      if (current()) { lifecycleAttempt.current = null; setSession(result.item); reloadAll() }
    } catch (cause) {
      const refusal = (cause as { outcome?: string })?.outcome === 'unknown' ? undefined : await knownRefusal(cause)
      if (refusal) lifecycleAttempt.current = null
      if (current()) setWriteError(refusal ? tr(refusal.key, refusal.fallback) : tr((cause as { outcome?: string })?.outcome === 'unknown' ? unknownSaveKey(cause) : 'inventory_check_save_failed', (cause as { outcome?: string })?.outcome === 'unknown' ? 'Save result unknown. Check the session before retrying.' : 'Check not saved. Try again.'))
    } finally { inFlight.current = false; if (current()) setBusy(false) }
  }

  const unavailableMembers = fresh && sessionId ? items.filter(item => item.current_product_available === false) : []
  const unavailableIds = new Set(unavailableMembers.map(item => String(item.product_id)))
  const renamedMembers = new Map(fresh && sessionId ? items.filter(item => item.current_product_available === true && item.current_product_name && item.current_product_name !== item.product_snapshot.name).map(item => [String(item.product_id), item]) : [])
  const visibleProducts = fresh ? (data?.items ?? []).filter(product => !unavailableIds.has(String(product.id))).map(product => ({ ...projectProduct(product, access.fields), ...(changedIds.includes(Number(product.id)) && !lotsReadSince.current.has(Number(product.id)) ? { lots_stale: true } : {}) })) : []
  const unavailableProducts = unavailableMembers.map(item => ({ ...projectProduct(item.product_snapshot, access.fields), id: item.product_id, quantity: null, damaged_quantity: null, checkable: false }))
  const observations: Record<string, InventoryCheckObservation> = {}
  if (fresh) for (const item of items) observations[String(item.product_id)] = { product_id: item.product_id, state: item.state, counted_quantity: canViewCounts ? item.counted_quantity : null, reason: item.reason, revision: item.revision, ...(access.fields.stock ? { baseline_quantity: item.baseline_quantity, current_quantity: item.current_quantity, stock_changed: item.stock_changed } : {}), ...(item.lot_lines?.length ? { lot_lines: item.lot_lines } : {}) }
  // Row badges: renamed originals keep their current row (the starting name is behind the hint); unavailable originals sit read-only below.
  const adornments: Record<string, ReactNode> = {}
  for (const [id, item] of renamedMembers) adornments[id] = <RowBadge text={tr('inventory_check_renamed_badge', 'Renamed')} hint={`${tr('inventory_check_original_name', 'Starting name')}: ${item.product_snapshot.name} · ${tr('inventory_check_current_name', 'Current name')}: ${item.current_product_name}`} />
  const unavailableAdornments = Object.fromEntries(unavailableMembers.map(item => [String(item.product_id), <RowBadge key="unavailable" text={tr('inventory_check_unavailable_badge', 'Unavailable')} hint={tr('inventory_check_unavailable_member_hint', 'This original product is unavailable. Its saved check remains read-only.')} />]))
  const frozen = Object.fromEntries([...attempts.current.values()].map(attempt => [String(attempt.productId), { patch: attempt.patch, revision: attempt.revision }]))

  // ---- The list counts by itself: pick products, type a count in each row, Submit once ----
  const listMode = fresh && !sessionId && section !== 'sessions' && !taskBoard && !!data?.simple
  // Optional sales columns (all off by default): the figures are asked for the products of this page only, and only while one is on.
  const salesAllowed = useMemo(() => access.fields.sales ? salesColumnsFor({ canViewCosts: access.fields.cost }) : [], [access.fields.sales, access.fields.cost])
  const salesPrefs = useColumnPreferences(salesColumnsSurfaceKey(user?.id), SALES_COLUMNS as SalesColumn[])
  const [salesDays, setSalesDaysState] = useState<SalesDays>(() => readSalesDays(user?.id))
  const setSalesDays = (days: SalesDays) => { setSalesDaysState(days); writeSalesDays(user?.id, days) }
  const salesShown = listMode ? shownSalesColumns(salesAllowed, salesPrefs.isVisible) : []
  const salesFigures = useInventorySalesFigures({ shown: salesShown, branchId: filters.branchId, days: salesDays, ids: salesIdsOf(listMode ? visibleProducts : []) })
  const sales: ListSales | undefined = salesShown.length ? { columns: salesShown.map(column => column.key), days: salesDays, range: salesFigures.range, text: (product, key) => salesCellText(salesFigures.figureOf(product.id), key, priceText) } : undefined
  // Issue mode needs the wired list at one branch and the right to issue.
  const issuingNow = issuing && listMode && access.canIssueTasks && !!branchId && data?.wired === true
  const grouping = listMode ? data?.grouping : undefined
  // Counting a task is open to anyone the server lets count it (picked up or not); the plain list needs only the count grant. Issue mode hides the count controls (typed counts are kept).
  // Counts belong to one branch (they are kept per branch on this device), so none can be typed until a branch is chosen: a shop with one active branch has it chosen at open, a shop with several asks first.
  // A closed task is read only, unless this device still holds counts typed for it (the Worker takes those): no count box and no Submit.
  const taskClosed = taskView && Object.keys(drafts).length === 0 && (tasks.board?.items.find(item => item.id === taskId)?.status ?? (fresh ? wiredRaw.current?.list.task?.status : undefined)) === 'closed'
  const selecting = listMode && access.canCheck && !!branchId && !issuingNow && !taskClosed && (!taskView || access.canWorkTasks)
  const selectedIds = Object.keys(drafts).filter(id => drafts[id].selected)
  function patchDraft(product: InventoryCheckProduct, change: (current: DraftEntry) => Partial<ListDraft>) {
    if (submitAttempt.current) return
    setDrafts(previous => {
      const id = String(product.id)
      const seen = finiteQuantity(product.quantity) ? product.quantity : null
      const current = previous[id] ?? { selected: false, count: '', checked: false, note: '', name: product.name, seen }
      const changed = change(current)
      const next = { ...current, ...changed, name: product.name, seen: 'count' in current && current.count !== '' && keepsMovedMark(changed) ? current.seen : seen, checkAt: product.check_at ?? null, ...(keepsMovedMark(changed) ? {} : { stockMoved: undefined }) }
      if (!next.selected && next.count === '' && next.note === '' && !next.reason && !Object.keys(next.lots ?? {}).length) { const rest = { ...previous }; delete rest[id]; return rest }
      return { ...previous, [id]: next }
    })
  }
  const draftHandlers = {
    // The total is the person's own figure: it never clears the typed dates, and typing a date never changes it.
    onCount: (product: InventoryCheckProduct, value: string) => patchDraft(product, current => ({ count: value, checked: false, selected: value.trim() !== '' ? true : current.selected })),
    onClear: (product: InventoryCheckProduct) => patchDraft(product, () => ({ count: '', checked: false, selected: false, note: '', reason: undefined, lots: undefined, stocked: undefined })),
    onClearLots: (product: InventoryCheckProduct) => patchDraft(product, () => ({ lots: undefined, stocked: undefined })),
    onCause: (product: InventoryCheckProduct, change: CountCause) => patchDraft(product, () => change),
    // "Count is right": a count typed by date is from now on measured against what each date holds now, or the next Submit would be refused again.
    onConfirmMoved: (product: InventoryCheckProduct) => patchDraft(product, current => { const lots = lotsSeenNow(product, current.lots); return { stockMoved: undefined, ...(lots ? { lots } : {}) } }),
    // A count typed on one received date (ic_lot_counts). The dates are checked against the typed total, never added into it.
    onLotCount: (product: InventoryCheckProduct, row: InventoryCheckLotRow, value: string) => patchDraft(product, current => {
      const lots = { ...(current.lots ?? {}) }
      if (value.trim() === '') delete lots[String(row.batchId)]
      else lots[String(row.batchId)] = { count: value, seen: row.quantity }
      return { lots, checked: false, selected: Object.keys(lots).length > 0 ? true : current.selected, stocked: stockedDatesOf(product) ?? current.stocked }
    }),
  }
  function clearSelection() {
    if (submitAttempt.current) return
    setDrafts({})
  }
  const submitBlocked = !selecting ? '' : !canWriteToServer ? tr('inventory_check_count_blocked_offline', 'Saving is unavailable while offline.')
    : selectedIds.length > MAX_SUBMISSION && typeof data?.capabilities?.productsPerSubmission !== 'number' ? tr('inventory_check_submit_too_many', 'Submit at most 500 products at a time.')
    : selectedIds.some(id => parseCount(drafts[id].count).kind !== 'valid' || !lotTotals(drafts[id].lots).valid) ?tr('inventory_check_submit_need_counts', 'Enter a count for every selected product.') : ''

  // ic_lot_counts: counts typed per received date, and (Full stock adjust) one Set from the count window. Both come from the answer's capabilities; with them absent nothing here exists.
  const lotCountsOn = fresh && data?.capabilities?.lotCounts === true
  // The switch went OFF under an open tab: counts typed per date cannot be sent, so they are dropped. The typed total is the person's own and stays.
  const datesOrphaned = fresh && !!data && !lotCountsOn && Object.values(drafts).some(entry => Object.keys(entry.lots ?? {}).length > 0)
  useEffect(() => {
    if (datesOrphaned) setDrafts(previous => Object.fromEntries(Object.entries(previous).map(([id, entry]) => [id, Object.keys(entry.lots ?? {}).length ? { ...entry, lots: undefined, checked: false } : entry])))
  }, [datesOrphaned])
  const directSetOn = lotCountsOn && data?.capabilities?.directSet === true && canWriteToServer && !!branchId
  // A Set answer (or refusal) carries the branch total of now. When the row's dates no longer add up to it, another date changed meanwhile: the row is marked changed, so it is not judged by its old dates
  // (nor turned into one total), and read again by id. Its dates alone would not do: taking them moves the branch total a second time.
  function readAgainIfDatesMiss(id: number, raw: WiredRaw) {
    const row = wiredResult(raw).items.find(item => Number(item.id) === id)
    if (!row || !datesMissBranch(row.quantity, row.lot_rows)) return
    lotsReadSince.current.delete(id)
    setChangedIds(previous => previous.includes(id) ? previous : [...previous, id])
    void refreshChanged([id])
  }
  // A Set can fail after its window was closed (or another product's opened): the message then names its product, which the window was doing until now.
  const windowOf = useRef(0); windowOf.current = detail ? Number(detail.id) : 0
  const sayForProduct = (product: InventoryCheckProduct, message: string) => setWriteError(windowOf.current === Number(product.id) ? message : `${product.name}: ${message}`)
  function stockMovedSinceCount(product: InventoryCheckProduct) {
    const id = Number(product.id)
    setDrafts(previous => markStockMoved(previous, new Set([id])))
    sayForProduct(product, tr('inventory_check_task_line_moved', 'Stock changed: count again'))
    lotsReadSince.current.delete(id)
    void refreshChanged([id])
  }
  // One Set per product (the window's button beside Total): typed dates are written as typed; a total alone goes on the dates the server answers on this press. One request, after its question.
  async function setFromRow(product: InventoryCheckProduct): Promise<boolean> {
    const id = Number(product.id), draft = drafts[String(id)]
    if (!wiredRaw.current || !current() || !directSetOn || inFlight.current || submitAttempt.current || !rowSetReady(product, draft)) return false
    // Reason and Note stand in the window, under the count: what is missing turns red there and takes the cursor.
    if (missingOf(draft)) { markMissing([String(id)]); return false }
    const { reason = '', stock_reason } = stockKindNoteWire(saysOf(draft), countAsks(draft))
    inFlight.current = true; setBusy(true); setWriteError('')
    try {
      let units = rowSetDatedUnits(product, draft)
      if (!units.length) {
        const answer = await readInventoryCheckLots({ productId: id, branchId, total: Number(draft.count) })
        if (!current()) return false
        if (!answer.set) {
          const dateless = !product.lot_rows?.length && !product.empty_lot_rows?.length
          sayForProduct(product, dateless ? tr('inventory_check_reason_no_lot', 'No received date') : tr('inventory_check_error_newest_date_small', 'Newest date is too small. Set the dates on Products.'))
          return false
        }
        // Sold or received since the count was typed: the total was counted against other books, so nothing is asked or written.
        if (seenIsNotNow({ quantity: answer.set.stock_now }, draft)) { stockMovedSinceCount(product); return false }
        units = [rowSetTotalUnit(product, draft, answer.set)]
      }
      const question = stockSetReview(t, units, branchName)
      if (units[0].scope === 'lot') question.items?.unshift({ label: `${product.name} · ${tr('inventory_check_branch_total', 'Branch total')}`, value: `${product.quantity} → ${Number(draft.count)}` })
      const confirmed = await askToConfirm(question)
      if (confirmed) swallowSecondTap()
      if (!confirmed || !current()) return false
      const body = rowSetBody(units, Number(branchId), reason, fixStockRequestId(product.check_session_id, id) ?? createClientRequestId('inventory_set'), stock_reason)
      const send = () => adjustStock(body)
      holdEchoes()
      let sent: unknown
      try { sent = await send() } catch (cause) { if (!isUnknownResult(cause)) throw cause; sent = await sendSetAgain(send) }
      if (!current() || !wiredRaw.current) return true
      const answer = sent as { batchId?: number; after: { lotQuantity?: number; branchQuantity: number }; lines?: Array<{ batchId: number; after: { lotQuantity: number } }>; issue_closed?: boolean }
      const written = answer.lines ?? ('lots' in body ? (body.lots ?? []).map(line => ({ batchId: line.batchId, after: { lotQuantity: line.quantity } })) : [{ batchId: answer.batchId ?? body.batchId, after: { lotQuantity: answer.after.lotQuantity ?? body.quantity } }])
      const branchAfter = answer.after.branchQuantity
      let next = wiredRaw.current
      for (const line of written) next = patchWiredRaw(next, { productId: id, branchId: Number(branchId), batchId: line.batchId, after: { lotQuantity: line.after.lotQuantity, branchQuantity: branchAfter } })
      wiredRaw.current = next
      setData(previous => wiredResult(next, previous))
      readAgainIfDatesMiss(id, next)
      ownSets.current.set(id, Date.now())
      heldEchoes.current?.delete(id)
      markSetHere(id)
      const dates = new Map(written.map(line => [line.batchId, line.after.lotQuantity]))
      setDrafts(previous => previous[String(id)] ? { ...previous, [String(id)]: draftAfterSet(previous[String(id)], branchAfter, dates) } : previous)
      notify(tr('inventory_check_set_done', 'Stock set'), 'success')
      // The writer closes the Issue itself when every recorded line matches after the Set and no approval waits, and says so (issue_closed): the row is patched from that flag, nothing is sent or read.
      if (answer.issue_closed === true) markIssueClosed(product, branchAfter)
      return true
    } catch (cause) {
      // Stock moved since the question's figures: nothing was written, the row is read again and the person decides again.
      if (current() && isStockMovedRefusal(cause)) {
        stockMovedSinceCount(product)
      } else if (current() && isUnknownResult(cause)) {
        sayForProduct(product, tr('inventory_check_set_unknown', 'Result unknown. Check the stock before trying again.'))
      } else if (current()) {
        // Each refusal says what it is (a waiting count, a disabled branch, maintenance); only an unknown failure is "not saved".
        const code = refusalCode(cause)
        const refusal = code && Object.hasOwn(OWN_REFUSALS, code) ? OWN_REFUSALS[code] : await knownRefusal(cause)
        if (stockRuleAsk(cause)) markMissing([String(id)])
        sayForProduct(product, tr(refusal?.key ?? 'inventory_check_save_failed', refusal?.fallback ?? 'Check not saved. Try again.'))
      }
      return false
    } finally { releaseEchoes(); inFlight.current = false; if (current()) setBusy(false) }
  }
  function markIssueClosed(product: InventoryCheckProduct, quantity: number) {
    if (!current() || !wiredRaw.current) return
    const raw = wiredRaw.current
    const before = raw.overlay.get(Number(product.id))
    if (!before?.check || before.check.state !== 'issue') return
    const overlay = new Map(raw.overlay)
    overlay.set(Number(product.id), { ...before, check: { ...before.check, state: 'ok', counted_quantity: quantity, seen_quantity: quantity, note: null } })
    const next = { ...raw, overlay }
    wiredRaw.current = next
    setData(previous => {
      const moved = wiredResult(next, previous)
      return moved.summary && previous?.summary && moved.summary.tooLarge !== true && previous.summary.tooLarge !== true ? { ...moved, summary: { ...moved.summary, issue: Math.max(0, previous.summary.issue - 1), ok: previous.summary.ok + 1 } } : moved
    })
  }
  // The popover of a row reads that one product's received dates (batches) at this branch when it opens: one request, never the page. A branch that is not chosen has no batches to read.
  // A fresh word on a product's received dates (GET /lots, or the dates a refused incomplete count answers) goes into the rows in place: no list is read, nothing typed is touched.
  function takeLots(answers: ReadonlyArray<{ productId: number; lots: InventoryCheckLotRow[]; more?: boolean }>) {
    const raw = wiredRaw.current
    if (!raw || !current() || !answers.length) return
    let next = raw
    for (const answer of answers) { next = patchWiredLots(next, answer.productId, answer); lotsReadSince.current.add(answer.productId) }
    wiredRaw.current = next
    setData(previous => wiredResult(next, previous))
  }
  const loadLots = useCallback(async (product: InventoryCheckProduct, signal: AbortSignal) => {
    const answer = await readInventoryCheckLots({ productId: product.id, branchId }, signal)
    if (!current()) throw new Error('stale')
    if (access.fields.stock && access.fields.received) takeLots([{ productId: Number(product.id), lots: answer.lots ?? [], more: answer.more === true }])
    return answer
  }, [branchId])

  // The stocked received dates of a draft's product: what its row lists now (nothing when the row cannot say: its dates are stale or too many, so the server decides), else, for a product on
  // another page, what its row listed when a date was last typed on it.
  function stockedFor(id: string, entry: DraftEntry) {
    const product = visibleProducts.find(candidate => String(candidate.id) === id)
    return product ? stockedDatesOf(product) : entry.stocked
  }
  // These products are counted as one total from now on: figures typed by date are dropped, the typed total and every other figure stay.
  function countAsTotal(ids: readonly string[]) {
    setDrafts(previous => {
      const next = { ...previous }
      for (const id of ids) {
        const entry = next[id]
        if (!entry) continue
        next[id] = { ...entry, totalOnly: true, ...(Object.keys(entry.lots ?? {}).length ? { lots: undefined, stocked: undefined, checked: false, selected: true, stockMoved: undefined } : {}) }
      }
      return next
    })
  }
  // A count that differs has no reason or note yet: nothing is sent, the field turns red, and the first one comes into view.
  function askReason(ids: readonly string[]) {
    markMissing(ids)
    setTimeout(() => {
      const gap = typeof document === 'undefined' ? null : document.querySelector<HTMLElement>('[data-inventory-check-row] [data-stock-gap]')
      const field = gap?.querySelector('button') ?? gap
      field?.scrollIntoView?.({ block: 'center' }); field?.focus()
    }, 50)
  }
  const reasonText = (ids: readonly string[]) => `${ids.some(id => missingOf(drafts[id]) === 'stock_reason_required') ? tr('stock_reason_required', 'Choose a reason.') : tr('inventory_check_reason_required', 'Enter why the count differs.')} ${t('products')}: ${ids.map(id => drafts[id]?.name).filter(Boolean).join(', ')}`
  const totalOnlyText = () => tr('inventory_check_error_total_only', 'Nothing was submitted. Count the marked products as one total. Other counts are kept.')
  async function submit() {
    if (!current() || !selecting || submitBlocked || inFlight.current || selectedIds.length === 0) return
    if (!submitAttempt.current) {
      const awaiting = movedAwaitingConfirmation(drafts)
      if (awaiting.length) { setWriteError(`${tr('inventory_check_confirm_moved', 'Nothing was submitted. Stock changed since you counted: confirm or change the count.')} ${t('products')}: ${awaiting.map(id => drafts[id].name).join(', ')}`); return }
      // Typed dates must add up to the total and name every stocked date of the product (the server refuses otherwise). The rows already carry the dates, so both are found here: no request is spent, the row says
      // what is wrong, and every typed count stays. The server's refusal remains the backstop for a date it knows and this screen does not (a stock-in on another device).
      if (lotCountsOn) {
        // Figures typed by date on a product whose dates no longer tell the whole story: the server would refuse them, so the product is asked for as one total here.
        const wrong = selectedIds.filter(id => { const row = visibleProducts.find(candidate => String(candidate.id) === id); return !!row && lotTotals(drafts[id].lots).dates > 0 && countsByTotal(row, drafts[id]) })
        if (wrong.length) {
          countAsTotal(wrong)
          setWriteError(`${totalOnlyText()} ${t('products')}: ${wrong.map(id => drafts[id].name).join(', ')}`)
          return
        }
        const open = selectedIds.filter(id => lotTotals(drafts[id].lots).dates > 0 && uncountedDates(stockedFor(id, drafts[id]), drafts[id].lots).length > 0)
        setUncounted(new Set(open))
        const off = selectedIds.filter(id => { const kind = countCheck({}, drafts[id]).kind; return kind === 'missing' || kind === 'too_many' })
        if (off.length) {
          setWriteError(`${tr('inventory_check_error_dates_not_total', 'Nothing was submitted. The received dates do not add up to the total. Other counts are kept.')} ${t('products')}: ${off.map(id => drafts[id].name).join(', ')}`)
          return
        }
        if (open.length) {
          setWriteError(`${tr('inventory_check_lots_uncounted', 'Nothing was submitted. Count every received date of each marked product.')} ${t('products')}: ${open.map(id => drafts[id].name).join(', ')}`)
          return
        }
      }
      // Now is not what was seen (a sale, another till): the same answer as the server's, before a reason is asked for a difference the row no longer shows.
      const movedSince = access.fields.stock ? selectedIds.filter(id => { const row = visibleProducts.find(candidate => String(candidate.id) === id); return !!row && seenIsNotNow(row, drafts[id]) }) : []
      if (movedSince.length) {
        setDrafts(previous => markStockMoved(previous, new Set(movedSince.map(Number))))
        setWriteError(`${tr('inventory_check_confirm_moved', 'Nothing was submitted. Stock changed since you counted: confirm or change the count.')} ${t('products')}: ${movedSince.map(id => drafts[id].name).join(', ')}`)
        return
      }
      const silent = access.fields.stock ? selectedIds.filter(id => missingOf(drafts[id])) : []
      if (silent.length) { askReason(silent); setWriteError(reasonText(silent)); return }
      const allLines: SubmissionLine[] = selectedIds.map(Number).sort((a, b) => a - b).map(productId => {
        const entry = drafts[String(productId)], count = parseCount(entry.count)
        const countedQuantity = count.kind === 'valid' ? count.value : 0
        const lots = lotCountsOn ? lotLines(entry.lots) : []
        const differs = access.fields.stock && countDiffers(entry)
        // A reason chosen while the count was still lower does not go with one that no longer is.
        const { reason: note, stock_reason } = differs ? stockKindNoteWire(saysOf(entry), countAsks(entry)) : {}
        return { productId, countedQuantity, seenQuantity: entry.seen, checked: access.fields.stock && entry.checked && !differs && !lots.length,
          ...(note ? { note } : {}), ...(stock_reason ? { stock_reason } : {}), ...(lots.length ? { lots } : {}) }
      })
      // One submission carries at most the plan's line cap (sent in capabilities): the lines that fit go now, the rest stay as drafts for the next Submit. Nothing is refused for being long.
      // The caps are present whenever the server enforces them (ic_lot_counts, or the wired page whose plain lines go through the same writer): the split follows the caps, not the lot switch.
      const { send, left } = splitSubmission(allLines, data?.capabilities?.lotLinesPerSubmission, data?.capabilities?.productsPerSubmission)
      if (send.length === 0) { setWriteError(tr('inventory_check_error_too_many_lines', 'This count is larger than one submission can carry. Submit part of it, then the rest.')); return }
      const lines = send
      const differing = lines.filter(line => access.fields.stock && ((line.seenQuantity !== null && line.countedQuantity !== line.seenQuantity) || !!line.lots?.some(entry => entry.counted !== entry.seen))).length
      const confirmed = await askToConfirm({
        title: tr('inventory_check_submit_review_title', 'Submit these counts?'),
        items: [{ label: t('products'), value: lines.length }, ...left.length ? [{ label: tr('inventory_check_submit_left', 'Left for the next submit'), value: left.length }] : [], { label: t('branch'), value: branchName ?? '—' }, ...access.fields.stock ? [{ label: tr('inventory_check_differences', 'Differences'), value: differing }] : []],
        confirmLabel: tr('inventory_check_submit', 'Submit'),
      })
      if (!confirmed || !current() || inFlight.current) return
      submitAttempt.current = { requestId: createClientRequestId('inventory_check'), lines, left: left.length, ...(taskView ? { taskId } : {}) }
      setDraftTick(value => value + 1)
    }
    const attempt = submitAttempt.current
    inFlight.current = true; setBusy(true); setWriteError('')
    try {
      const answer = await submitInventoryCheckCounts(writeScope, { branchId: Number(branchId), requestId: attempt.requestId, lines: attempt.lines, ...(attempt.taskId ? { taskId: attempt.taskId } : {}) })
      if (current()) {
        const sent = new Set(attempt.lines.map(line => String(line.productId)))
        submitAttempt.current = null
        const rest = Object.fromEntries(Object.entries(draftsRef.current).filter(([id]) => !sent.has(id)))
        setDrafts(rest)
        // This count may have been the task's last: the answer says so. The device copy follows at once (a view that is about to leave would never run its autosave).
        const taskOutcome = taskSubmitOutcome(answer)
        const closedTask = taskOutcome !== null
        notify(taskOutcome === 'waiting' ? tr('inventory_check_task_done_waiting', 'All counted. Waiting for approval.') : taskOutcome === 'closed' ? tr('inventory_check_task_done_closed', 'All counted. The task is closed.') : attempt.left > 0 ? tr('inventory_check_submitted_part', '{sent} products submitted. {left} more are still on the page: press Submit again.').replace('{sent}', String(sent.size)).replace('{left}', String(attempt.left)) : attempt.taskId ? tr('inventory_check_submitted', 'Counts submitted') : tr('inventory_check_submitted_waiting', 'Counts submitted. Waiting for approval.'), 'success')
        if (draftAuthority && isDraftAuthorityCurrent(draftAuthority)) {
          const data = serializeCountDraft(rest, null)
          if (data) writeWorkDraft(draftAuthority.draftKey, data); else clearWorkDraft(draftAuthority.draftKey)
        }
        // A close that leaves for the board does not read it here: the board reads itself when it opens (one board read, not two).
        const leavesForBoard = closedTask && Object.keys(rest).length === 0
        if (attempt.taskId) { if (closedTask) taskClosedBySelf.current = true; if (!leavesForBoard) void tasks.refresh() }
        if (leavesForBoard) { toBoard(); return }
        // From the list only the counted rows and the status figures are read again, never the page.
        if (wiredRaw.current && wiredNow && !attempt.taskId && !sessionId) { setChangedHere(new Set()); void refreshChanged(attempt.lines.map(line => line.productId), { summary: true }) }
        else reloadAll()
      }
    } catch (cause) {
      const unknown = (cause as { outcome?: string })?.outcome === 'unknown'
      const refusal = unknown ? undefined : await knownRefusal(cause)
      if (!unknown) { submitAttempt.current = null; setDraftTick(value => value + 1) }
      if (current() && (cause as { code?: unknown })?.code === 'inventory_check_stock_changed') {
        // The products the server names were counted against stock that has moved since: every typed figure stays, the checked marks go, and the named rows show the stock now beside the figure for the counter to confirm.
        const named = new Set(Array.isArray((cause as { productIds?: unknown }).productIds) ? ((cause as { productIds: unknown[] }).productIds).map(Number) : [])
        setDrafts(previous => markStockMoved(previous, named))
        reloadAll()
      }
      // The server names products it will not take by date (their dates miss the branch total): they switch to one total.
      if (current() && (cause as { code?: unknown })?.code === 'inventory_check_total_only' && Array.isArray((cause as { productIds?: unknown }).productIds)) countAsTotal((cause as { productIds: unknown[] }).productIds.map(String))
      const stale = current() && wiredRaw.current ? staleLotFigures(cause, visibleProducts, Number(branchId)) : null
      const incomplete = current() && wiredRaw.current && (cause as { code?: unknown })?.code === 'inventory_check_lots_incomplete' ? incompleteLotAnswers(cause) : null
      if (stale && wiredRaw.current) {
        // The answer names the figures the server found: the rows take them (no page is read) and the person counts again against what is shown now.
        let raw = wiredRaw.current
        for (const conflict of stale.conflicts) raw = patchWiredRaw(raw, conflict)
        wiredRaw.current = raw
        setData(previous => wiredResult(raw, previous))
      } else if (incomplete) {
        // A date was left out: the rows take the dates as they are now and every typed count stays; the person counts the missing date and submits again.
        takeLots(incomplete)
      } else if (current() && !unknown && isStaleConflict(cause)) reloadAll()
      // The server names the products whose earlier count is being applied, that left a date out, or that must be one total (the refusal is the same whatever figure was typed): the person is told which, and the counts are kept.
      // A count the server found different and unexplained: the rows are read again, so the field shows, and it is marked.
      if (current() && ['stock_reason_required', 'stock_note_required', 'inventory_check_reason_required'].includes(String((cause as { code?: unknown })?.code)) && Array.isArray((cause as { productIds?: unknown }).productIds)) {
        askReason((cause as { productIds: unknown[] }).productIds.map(String))
        reloadAll()
      }
      const busy = ['stock_reason_required', 'stock_note_required', 'inventory_check_reason_required', 'inventory_check_count_in_progress', 'inventory_check_lots_incomplete', 'inventory_check_total_only'].includes(String((cause as { code?: unknown })?.code)) && Array.isArray((cause as { productIds?: unknown }).productIds)
        ? ((cause as { productIds: unknown[] }).productIds).map(id => draftsRef.current[String(id)]?.name).filter((name): name is string => typeof name === 'string' && name !== '') : []
      if (current()) setWriteError(refusal ? `${tr(refusal.key, refusal.fallback)}${busy.length ? ` ${t('products')}: ${busy.join(', ')}` : ''}${stale ? ` ${stale.changed.map(item => `${item.name}${item.receivedAt ? ` (${fmtDateOnly(item.receivedAt)})` : ''}: ${item.was ?? '—'} → ${item.now}`).join('; ')}` : ''}` : tr(unknown ? unknownSaveKey(cause) : 'inventory_check_save_failed', unknown ? 'Save result unknown. Check the session before retrying.' : 'Check not saved. Try again.'))
    } finally { inFlight.current = false; if (current()) setBusy(false) }
  }
  // Counts approval (ic_fix_stock): approving changes stock, so the person must hold the extra, may adjust stock and be online.
  const canDecide = fresh && !!approval && approval.can_approve && data?.capabilities?.approveCounts === true && canWriteToServer
  // Closing moves no stock, so it needs the extra but not the right to adjust stock.
  const canClose = fresh && !!approval && approval.can_approve && canWriteToServer
  // Lines the approval applied: the panel's items and the session's product rows take the stock the answer says (no read), as Fix stock does for its row.
  function takeAppliedStock(stock: Record<string, number>) {
    setItems(previous => withAppliedStock(previous, stock))
    setData(previous => previous ? { ...previous, items: withAppliedRowStock(previous.items ?? [], stock, items) } : previous)
  }
  const { refusedLines, lineErrors, decideApproval, decideLine } = useInventoryCheckApproval({ sessionId, approval, items, capabilities: data?.capabilities, writeScope, inFlight, current, setBusy, setApproval, setWriteError,
    askToConfirm, tr, notify, knownRefusal, unknownSaveKey, reload: reloadAll, setApplied: takeAppliedStock })
  // The owner's summary: check counts only. A session shows its own counts in the session bar, and the old contract sends none.
  const checkInfo = !sessionId && !!data?.simple
  const summary = fresh && checkInfo ? data?.summary : undefined
  // Too many checked products to count: the server sends no counts and no dates and refuses the status and date filters, so none of those controls is drawn (a chip would only lead to a refusal).
  const tooLarge = summary?.tooLarge === true
  const counts = summary && summary.tooLarge !== true ? summary : undefined
  // The wired page has no "In check" (nothing is in a session there) and, with a branch chosen, its one status choice is the chip rail: the numbers ride on its chips.
  const cards: StatCardDef[] = counts ? (['not_checked', 'in_check', 'waiting'] as const).filter(key => !(data?.wired === true && key === 'in_check') && (key !== 'waiting' || counts.waiting !== undefined)).map(key => ({
    key, label: key === 'waiting' ? tr('inventory_check_approval_pending', 'Attention!') :tr(`inventory_check_status_${key}`, key === 'not_checked' ? 'Not checked' : 'In check'), value: key === 'waiting' ? counts.waiting ?? 0 : counts[key],
  })) : []
  // The status choice, in one row that scrolls sideways (the shared chip rail): every status the viewer can see, with how many products are in it.
  // A task view reads its list without a summary (summary=0): whatever figures are held are the branch's, so no chip carries one there.
  const chipCounts = taskView ? undefined : counts
  const statusChips: Array<{ value: string; label: string; count?: number }> = [{ value: '', label: t('all') },
    { value: 'not_checked', label: tr('inventory_check_status_not_checked', 'Not checked'), count: chipCounts?.not_checked },
    ...(chipCounts?.waiting !== undefined ? [{ value: 'waiting', label: tr('inventory_check_approval_pending', 'Attention!'), count: chipCounts.waiting }] : []),
    ...(data?.capabilities?.fixStock && chipCounts?.waiting === undefined && chipCounts?.pending !== undefined ? [{ value: 'pending', label: tr('inventory_check_approval_pending', 'Attention!'), count: chipCounts.pending }] : [])]
  const rowEditing = Object.values(editingRows).some(Boolean)
  const controlsLocked = busy || !!createAttempt.current || rowEditing
  // The date chips (the wired list with a branch or several chosen: counts are per branch, and the server sends no days for too many products). The chosen day stays on the rail even if the summary stops listing it, so "All" is always one tap away.
  const dayChips = wiredNow && !sessionId && section === 'products' && filters.branchId && !tooLarge ? dayChipsOf(checkDaysOf(data?.summary), filters.checkedOn ?? '') : []
  // The row stays on screen while a read is under way (the chips wait, the counting buttons are disabled): it never flickers away with the list.
  const barShown = checkInfo && section !== 'sessions' && (access.canCheck || dayChips.length > 0)
  // "Not checked" products have no date, so a date beside it would always be an empty list: choosing a date leaves that status.
  function chooseDay(day: string) { changeFilters({ checkedOn: day, ...(day && isMultiActive(filters.checkState, 'not_checked') ? { checkState: parseMultiValues(filters.checkState).filter(value => value !== 'not_checked').join(',') } : {}) }) }
  // The rail takes several states at once with All alone; the older list (one state per read) takes one.
  function chooseCheckState(value: string) {
    const next = !value || !wiredNow ? value : toggleMultiValue(filters.checkState, value)
    const checkState = next === 'all' ? '' : next
    changeFilters({ checkState, ...(isMultiActive(checkState, 'not_checked') ? { checkedOn: '' } : {}) })
  }
  // Typing is read after a pause. A row being edited holds the list still (the controls are disabled), so the pause restarts once it is done.
  useEffect(() => {
    if (query === appliedQuery || controlsLocked) return
    const timer = window.setTimeout(() => { setAppliedQuery(query); setPage(1) }, SEARCH_PAUSE_MS)
    return () => window.clearTimeout(timer)
  }, [query, appliedQuery, controlsLocked, section])

  // Session bar facts. The single-session read sends no creator name or branch name: the list's creator rides in the
  // selection, the viewer's own username covers their own sessions, and the branch comes from the branch list.
  const progress = session?.progress ?? { total: items.length, done: items.filter(item => item.state === 'done').length, issue: items.filter(item => item.state === 'issue').length, unstarted: items.filter(item => item.state === 'unstarted').length }
  const ownSession = !!session && Number(session.created_by) === Number(user?.id)
  const creatorName = session?.creator_name ?? selection.creatorName ?? (ownSession ? String(user?.username || '') : '')
  const sessionDetails = session ? [fmtDateTime24(session.started_at), branchName, creatorName].filter(Boolean).join(' · ') : ''

  // Count: why it is unavailable is the answer to "why can't I press it". A search still waiting for its pause is not the list on screen yet.
  const countBlocked = busy || rowEditing ? tr('inventory_check_count_blocked_busy', 'Finish or cancel the open check first.')
    : !fresh || query !== appliedQuery ? tr('inventory_check_count_blocked_loading', 'Wait for the list to finish loading.')
    : !canWriteToServer ? tr('inventory_check_count_blocked_offline', 'Saving is unavailable while offline.')
    : !branchId ? tr('inventory_check_count_blocked_branch', 'Choose a branch first.')
    : !countableIds.length ? tr('inventory_check_count_blocked_empty', 'No products on this page to count.') : ''
  const countLabel = createAttempt.current ? t('retry') : tr('inventory_check_start_page', 'Count')
  // The status choice exists once an answer has shown which list this is: the check-status list (ic_simple) has it everywhere; the older list has it only inside a session
  // (its unstarted | done | issue) -- so no choice is drawn for it on the Products list, and none before the first answer.
  const statusFilter = !!data && (data.simple === true || !!sessionId)
  const filtersActive = countActiveFilters(filters, { branch: branches.length > 1, state: statusFilter, group: !!grouping }) > 0 || !!query.trim() || !!filters.checkedOn
  const sessionFiltersActive = !!(sessionFilters.status || sessionFilters.mine || sessionFilters.waiting || sessionRange.startDate || sessionRange.endDate || (branches.length > 1 && !!branchId))
  const loadedNothing = !taskBoard && !loading && fresh && !unavailableProducts.length && !(section === 'sessions' ? sessions?.items.length : visibleProducts.length)

  // A scan points at the one exact row of the list on screen (product rows only: Count sessions and the Tasks board have none).
  const showsProductRows = section !== 'sessions' && !taskBoard
  const scanHit = scan && fresh && showsProductRows ? scanHitOf(visibleProducts, scan.query, access.fields.barcode) : null
  const focusRequest: InventoryCheckFocusRequest | undefined = scan && scanHit ? { id: scanHit.id, token: scan.token, target: scan.target } : undefined
  const scanMissed = !!scan && loadedNothing && showsProductRows
  // A scanned code is a typed search, which is answered flat: no groups, so nothing is collapsed around the hit.
  const scanRef = useRef(scan)
  scanRef.current = scan
  const scanHitId = useRef<string | null>(null)
  scanHitId.current = scanHit ? String(scanHit.id) : null
  // After the scanned row is saved the next scan starts clean: on a desktop or tablet the search is emptied and focused, on a phone the list stays.
  const onCommitted = useCallback((id: number | string): boolean => {
    if (!scanRef.current || scanHitId.current !== String(id)) return false
    setScan(null)
    if (!atLeast(768)) return false
    applyQueryRef.current('', false)
    setSearchFocus(value => value + 1)
    return true
  }, [])
  useEffect(() => {
    if (searchFocus && !controlsLocked) { searchRef.current?.focus(); setSearchFocus(0) }
  }, [searchFocus, controlsLocked])
  // A miss leaves the code selected in Search so the next one replaces it; only a desktop-sized screen takes focus (no phone keyboard).
  useEffect(() => {
    if (!scanMissed) return
    if (!compact) searchRef.current?.focus()
    searchRef.current?.select()
  }, [scanMissed, scan?.token])

  const facetsLimited = fresh ? data?.facetsLimited : undefined

  const rowProps = { openProductId: detail?.id, canViewStock: access.fields.stock, canViewCounts, t, onOpenProduct: openDetail } as const
  const rowRefusals: Record<string, string> = {}
  for (const id of uncounted) {
    const entry = drafts[id]
    const missing = entry && lotTotals(entry.lots).dates > 0 ? uncountedDates(stockedFor(id, entry), entry.lots) : []
    if (missing.length) rowRefusals[id] = tr('inventory_check_lots_uncounted_row', 'Not counted: {dates}').replace('{dates}', missing.map(date => date.receivedAt ? fmtDateOnly(date.receivedAt) : '—').join(', '))
  }
  if (lotCountsOn) for (const [id, entry] of Object.entries(drafts)) if (entry.totalOnly && entry.count.trim() === '') rowRefusals[id] = tr('inventory_check_total_only_row', 'Count as one total')
  // Fetched already (the usual case: it came with the answer): drawn directly, so no Suspense turn and no flat frame. Otherwise the lazy wrapper, as before.
  const GroupedList = groupedListLoaded()?.default ?? InventoryCheckGroupedList
  // From 1024px the list has a header row: the pager stands above it and the Columns button at its far right.
  const headerRow = sheetWidth && listMode && fresh && visibleProducts.length > 0 && !taskBoard
  const salesControl = (part: 'all' | 'columns' | 'period') => listMode && filters.branchId && salesAllowed.length ? <InventoryCheckSalesControls part={part} columns={salesChooserColumns(salesAllowed, t)} isVisible={salesPrefs.isVisible} toggle={salesPrefs.toggle} reset={salesPrefs.reset}
    showing={salesShown.length > 0} days={salesDays} onDays={setSalesDays} failed={salesFigures.failed && !salesFigures.denied} onRetry={salesFigures.retry} touch={taskView} t={tr} /> : null
  const salesControls = salesControl(headerRow ? 'period' : 'all')
  const headerColumns = headerRow ? salesControl('columns') : null
  // The window shows the row as it stands now (a Set or a read by id changes it while the window is open).
  const detailNow = detail ? visibleProducts.find(product => product.id === detail.id) ?? detail : null
  const listRowProps = { products: visibleProducts, openProductId: detail?.id, drafts, selecting, rowRefusals, changedHere, locked: busy || !!submitAttempt.current, ...(issuingNow ? { picks, onPick: togglePick } : {}), canViewStock: access.fields.stock, canViewCounts,
    ...(access.fields.price ? { priceText, promotionRules: data?.promotionRules, exchangeRate } : {}),
    // Cost only for a viewer canViewAcquisitionCosts allows (fields.cost); the Worker sends the cost keys to nobody else either.
    ...(access.fields.cost ? { costText: priceText, onOpenCost: setCostFor } : {}), focusRequest, onCountEntered: onCommitted, t, onOpenProduct: openDetail, ...(selecting && !issuingNow ? { onOpenCount: openCount, advanceRequest } : {}), onCount: draftHandlers.onCount, onCause: draftHandlers.onCause, onConfirmMoved: draftHandlers.onConfirmMoved, ...(sales ? { sales } : {}), ...(headerColumns ? { columnsSlot: true } : {}),
    ...(lotCountsOn && branchId ? { lotCounts: true, loadLots } : {}), needReason }
  const canCheckRows = fresh && canEdit && session?.status === 'open' && canWriteToServer && !lifecycleAttempt.current
  // One column header for the whole list, pinned with the controls: the rows below line up under it from 1024px.
  const sheetHeader = fresh && visibleProducts.length && section !== 'sessions' && !taskBoard
    ? listMode ? <InventoryCheckListHeader selecting={selecting} canViewStock={access.fields.stock} canViewCounts={canViewCounts} sales={sales} trailing={headerColumns} t={t} />
      : <InventoryCheckSheetHeader canCheck={canCheckRows} inSession={!!sessionId} canViewStock={access.fields.stock} canViewCounts={canViewCounts} t={t} /> : null

  // Fix stock and the Sales link (ic_fix_stock) sit in the product's detail: Fix stock for someone who may adjust stock, the link for someone who may read sales.
  const rights = effectivePermissions(user)
  const offered = fresh && !!detail && data?.capabilities?.fixStock === true
  const fixOpening = offered && detail && canWriteToServer && rights.can('inventory', 'adjust')
    ? fixStockOpening(detail, { session: sessionId && session ? { id: sessionId, branchId: Number(session.branch_id) } : null, observation: observations[String(detail.id)], listBranchId: branchId,
      pending: detail.check_pending === true || (!!sessionId && approval?.status === 'pending'),
      canViewStock: access.fields.stock, label: tr('inventory_check_fix_stock_reason', 'Inventory check') })
    : null
  // The session that holds the waiting request: the overlay names it. The product's latest count may be a newer session (an observation made after the submission), which has no approval.
  const pendingSessionOf = (product: InventoryCheckProduct): string | null => product.pending_session_id ?? product.check_session_id ?? null
  // A product waiting for approval opens that session: the panel with Approve all and the per-line decisions.
  function openRequest(branch: string, session: string) {
    setDetail(null); setSection('products'); onSelect({ branchId: branch, sessionId: session })
  }
  // The stock window resumes an unfinished stock session of this person instead of opening a new one: say so rather than open something else.
  function stockSessionOpen(): boolean {
    const unfinished = readWorkDraft<{ lines?: unknown }>(scopedWorkDraftKey('fast_stockin'))?.data?.lines
    if (!Array.isArray(unfinished) || !unfinished.length) return false
    notify(tr('inventory_check_fix_stock_open_draft', 'Finish or discard your open stock session first.'), 'warning')
    return true
  }
  function openFixStock(opening: FixStockOpening) {
    if (stockSessionOpen()) return
    setDetail(null)
    holdEchoes()
    setFixStock(opening)
  }
  async function openAdjustStock(product: InventoryCheckProduct) {
    if (adjustAsked.current || stockSessionOpen()) return
    const id = Number(product.id), branch = Number(sessionId && session ? session.branch_id : branchId) || null
    adjustAsked.current = true
    try {
      const { getProductsByIds } = await import('../../api/productReadTransport.ts')
      const result = await getProductsByIds([id], { include: 'branch_stock' }) as { items?: Array<Record<string, unknown> & { id: number; name: string }> }
      const found = result.items?.find(item => Number(item.id) === id)
      if (!current() || windowOf.current !== id) return
      if (!found) throw new Error('product not read')
      setDetail(null)
      holdEchoes()
      setAdjusting({ product: found, branchId: branch })
    } catch { if (current()) sayForProduct(product, tr('inventory_check_load_failed', 'Inventory not loaded. Try again.')) }
    finally { adjustAsked.current = false }
  }
  // After a save from either stock window only the saved products' rows are read again, in one request; typed counts stay.
  function stockSaved(windowProduct: number) {
    const raw = wiredRaw.current
    if (!raw || !wiredNow) { reloadAll(); return }
    // The session's draft says which products it saved; none (or the draft already gone): the window's own.
    const written = stockSessionSavedScope()?.productIds
    const ids = written?.length ? written : [windowProduct]
    const shown = new Set(raw.list.items.map(row => Number(row.id)))
    const saved = ids.filter(id => shown.has(id))
    for (const id of saved) {
      ownSets.current.set(id, Date.now())
      heldEchoes.current?.delete(id)
      lotsReadSince.current.delete(id)
      markSetHere(id)
    }
    void refreshChanged(saved)
  }
  // ---- Count tasks: the board, issuing, picking up, handing back, closing ----
  const taskRow: InventoryCheckTask | null = taskView ? tasks.board?.items.find(item => item.id === taskId) ?? null : null
  const sheetTask = detailsId ? tasks.board?.items.find(item => item.id === detailsId) ?? null : null
  const sheetCount = countId ? [...outside.data?.active ?? [], ...outside.data?.items ?? []].find(item => item.id === countId) ?? null : null
  const closedTaskPages = tasks.board?.closed
  const closedPages = closedTaskPages && { ...closedTaskPages, more: closedTaskPages.more || (!!outside.data && outside.data.page * outside.data.pageSize < outside.data.total) }
  // A task the board no longer lists (an old one): its bar says what the list answered about it (closed or open, how many products) instead of pulsing for a progress that will never come.
  const boardSettled = !!tasks.board || tasks.failed || !!tasks.refusal
  const listTask = taskView && fresh ? wiredRaw.current?.list.task : undefined
  const hasWiredBranchList = !!data?.branches?.length
  useEffect(() => {
    if (!taskBoard || hasWiredBranchList || taskBranches) return
    let live = true
    void readActiveBranches().then(list => { if (live && current()) { if (list) setTaskBranches(list); else setTaskBranchesFailed(true) } })
    return () => { live = false }
  }, [taskBoard, hasWiredBranchList, taskBranchesTry])
  // The board makes no list read, so the one active branch is chosen here (as a list open chooses it).
  useEffect(() => {
    if (taskBoard && !branchId && branches.length === 1) onSelect({ branchId: String(branches[0].id), sessionId: '', knownBranches: branches })
  }, [taskBoard, branchId, branches.length])
  // Leaving Inventory ends Issue mode; the Tasks board's Issue button asks for it, and it opens once the Inventory section shows.
  useEffect(() => {
    if (section !== 'products') { setIssuing(false); setPicks(new Set()); return }
    if (issueIntent.current) { issueIntent.current = false; setIssuing(true) }
  }, [section])
  function togglePick(product: InventoryCheckProduct) {
    const id = Number(product.id)
    setPicks(previous => { const next = new Set(previous); if (!next.delete(id)) next.add(id); return next })
  }
  const issueScope = taskScopeOf(picks, { query: appliedQuery, filters })
  const maxProducts = tasks.board?.capabilities.maxProducts
  // A frozen attempt (after an unknown outcome) is resent as it was, whatever the page shows now.
  const issueBlocked = tasks.retrying === 'issue' ? ''
    : !issueScope ? tr('inventory_check_task_scope_needed', 'Select products or set a filter first.')
      : typeof maxProducts === 'number' && picks.size > maxProducts ? taskRefusalSentence(t, { code: 'inventory_check_task_too_many', total: picks.size, limit: maxProducts }) ?? '' : ''
  async function issueTask() {
    if (!current() || !issuingNow || issueBlocked || tasks.busy) return
    const scope = issueScope
    if (!scope) return
    const review = {
      title: tr('inventory_check_task_issue_review_title', 'Issue a count task?'),
      items: [...'productIds' in scope ? [{ label: t('products'), value: scope.productIds.length }] : [{ label: t('filters'), value: filterScopeText(t, scope.filters.query ?? '', scope.filters) }], { label: t('branch'), value: branchName ?? '—' }],
      confirmLabel: tr('inventory_check_task_issue', 'Issue'),
    }
    setWriteError('')
    const outcome = await tasks.issue(Number(branchId), scope, review)
    if (!current()) return
    if (outcome.kind === 'done') {
      const item = (outcome.result as { item?: InventoryCheckSession } | null)?.item
      const issuedTotal = item?.progress?.total
      notify(typeof issuedTotal === 'number' ? tr('inventory_check_task_issued', 'Task issued · Products: {count}').replace('{count}', String(issuedTotal)) : tr('inventory_check_task_issued_plain', 'Task issued'), 'success')
      setIssuing(false); setPicks(new Set())
    } else if (outcome.kind === 'refused') {
      setWriteError(outcome.message)
      if (outcome.code === 'inventory_check_issue_required') setIssuing(false)
    } else if (outcome.kind === 'unknown') setWriteError(outcome.message)
  }
  // On the board a task names its own branch: the choice on the header may be All or several.
  const draftKeyOfTask = (task: InventoryCheckTask) => scopedWorkDraftKey(countDraftBaseKey(String(task.branch_id), task.id))
  const branchNameOf = (id: number) => branches.find(branch => branch.id === id)?.name ?? branchName
  // How many counts this device holds, typed and not submitted, for a task (the open view's own, or the device copy of another).
  function draftCountOfTask(task: InventoryCheckTask): number {
    if (taskView && task.id === taskId) return Object.keys(draftsRef.current).length
    const stored = readWorkDraft<unknown>(draftKeyOfTask(task))
    return stored ? Object.keys(parseCountDraft(stored.data)?.entries ?? {}).length : 0
  }
  function toastOrError(outcome: { kind: 'refused'; message: string; tone: 'warning' | 'error' } | { kind: 'unknown'; message: string }) {
    if (outcome.kind === 'refused' && outcome.tone === 'warning') notify(outcome.message, 'warning')
    else setWriteError(outcome.message)
  }
  async function pickupTask(task: InventoryCheckTask) {
    if (!current()) return
    setWriteError('')
    const outcome = await tasks.pickup(task, taskReview(t, 'pickup', task, branchNameOf(task.branch_id)), { leaving: !taskView })
    if (!current()) return
    if (outcome.kind === 'done') { if (!taskView) onSelect({ branchId: String(task.branch_id), sessionId: '', taskId: task.id }) }
    else if (outcome.kind === 'refused' || outcome.kind === 'unknown') toastOrError(outcome)
  }
  // Handing back gives the task up: the counts typed for it on this device go (the review says how many).
  async function releaseTask(task: InventoryCheckTask) {
    if (!current()) return
    setWriteError('')
    const count = draftCountOfTask(task)
    const outcome = await tasks.release(task, taskReview(t, 'release', task, branchNameOf(task.branch_id), count), { leaving: taskView })
    if (!current()) return
    if (outcome.kind === 'done') {
      if (count > 0) {
        clearWorkDraft(draftKeyOfTask(task))
        if (taskView && task.id === taskId) { submitAttempt.current = null; setDrafts({}) }
      }
      if (taskView) toBoard()
    } else if (outcome.kind === 'refused' || outcome.kind === 'unknown') toastOrError(outcome)
  }
  /** A sent count goes back to be counted again. Whether stock moved since the count is read when the question is asked, for a viewer who may see stock. */
  async function recountTask(task: InventoryCheckTask) {
    if (!current()) return
    setWriteError('')
    const { message, items } = taskReview(t, 'release', task, branchNameOf(task.branch_id))
    const moved = () => access.fields.stock ? readInventoryCheckTaskDetails(task.id).then(details => movedProducts(details.stock_differences ?? []), () => 0) : Promise.resolve(0)
    const outcome = await tasks.recount(task, () => askRecount({ name: message ?? '', items: items ?? [], moved: moved() }))
    if (current() && (outcome.kind === 'refused' || outcome.kind === 'unknown')) toastOrError(outcome)
  }
  /** The same for a count made without a task: it becomes a task of the person who counted. */
  async function recountCount(target: InventoryCheckSession) {
    if (!current()) return
    setWriteError('')
    const branchName = branchNameOf(target.branch_id) ?? target.branch_name ?? null
    const progress = target.progress
    const items = [...(progress ? [{ label: tr('inventory_check_counted', 'Counted'), value: `${progress.done + progress.issue}/${progress.total}` }] : []), { label: tr('branch', 'Branch'), value: branchName || '—' }]
    const moved = () => access.fields.stock ? readInventoryCheckSessionUnits(target.id).then(answer => movedProducts(answer.units ?? []), () => 0) : Promise.resolve(0)
    const outcome = await tasks.recountCount(target.id, () => askRecount({ name: `${tr('inventory_check_count', 'Count')} · ${sessionDisplayName(target, branchName)}`, items, moved: moved() }))
    if (current() && outcome.kind !== 'cancelled') reloadAll()
    if (current() && (outcome.kind === 'refused' || outcome.kind === 'unknown')) toastOrError(outcome)
  }
  async function closeTask(task: InventoryCheckTask) {
    if (!current()) return
    setWriteError('')
    const outcome = await tasks.close(task, taskReview(t, 'close', task, branchNameOf(task.branch_id)))
    if (current() && (outcome.kind === 'refused' || outcome.kind === 'unknown')) toastOrError(outcome)
  }
  async function approveTask(task: InventoryCheckTask) {
    if (!current()) return
    setWriteError('')
    let seenAt: string | null = null
    let held: ShownUnits | null = null
    const branchName = branchNameOf(task.branch_id)
    const outcome = await approveThenOfferSet({ task, branchName, t, tr,approve: (target, review) => tasks.approve(target, review, seenAt), readDetails: readInventoryCheckTaskDetails, askToConfirm, askCauses: askSetCauses, setStock: body => adjustStock(body), canSet: canWriteToServer && rights.can('inventory', 'adjust'), notify, current,
      heldUnits: () => held,
      figuresReview: async () => {
        const details = await readInventoryCheckTaskDetails(task.id)
        held = { differences: details.stock_differences, branchId: details.task?.branch_id }
        seenAt = [...(details.counted_units ?? details.counted_figures ?? [])].map((unit) => unit.counted_at ?? '').sort().at(-1) || null
        const figures = details.counted_units ? figuresFromUnits(t, details.counted_units) : details.counted_figures ? figuresFromCounted(t, details.counted_figures) : null
        return figures ? approveFiguresReview(t, approveReview(t, task, branchName), figures, branchName, !!details.counted_units) : null
      } })
    if (current() && (outcome.kind === 'refused' || outcome.kind === 'unknown')) toastOrError(outcome)
  }
  // A waiting count (no open task) is approved here: the dialog lists every counted line, and the second step offers Set for the lines that still differ.
  async function approveCount(target: InventoryCheckSession, reopened = false) {
    if (!current()) return
    setWriteError('')
    const withStock = access.fields.stock
    let held: ShownUnits | null = null
    // A count of a branch disabled since is named by its own record, and no Set follows it: stock there is closed, and a Set must not land on another branch.
    const open = branches.find(branch => branch.id === Number(target.branch_id))
    const branchName = open?.name ?? target.branch_name ?? null
    // Nothing is approved unseen: the dialog lists what this read answers, and its revision lets the server refuse a count that changed since.
    const shown = await readInventoryCheckSession(target.id).catch(() => null)
    if (!current()) return
    if (!shown) { setWriteError(tr('inventory_check_load_failed', 'Inventory not loaded. Try again.')); return }
    const outcome = await approveThenOfferSubject({
      id: target.id,
      held: () => held,
      review: async () => {
        held = null
        const head = { title: tr('inventory_check_count_approve_review_title', 'Approve this count?'), message: sessionDisplayName(target, branchName), note: tr('inventory_check_count_approve_note', 'Approving does not change stock.'), confirmLabel: tr('inventory_check_task_approve', 'Approve') }
        const lines = shown.items
        const units = withStock ? (await readInventoryCheckSessionUnitsAll(target.id).catch(() => null))?.units ?? null : null
        if (units) held = { differences: units.filter(unit => unit.differs).map(({ differs: _differs, ...unit }) => unit), branchId: target.branch_id }
        const figures = units ? [...figuresFromUnits(t, units), ...figuresFromItems(lines, true)] : figuresFromItems(lines)
        return approveFiguresReview(t, head, figures, branchName, !!units)
      },
      approve: review => tasks.approveCount(target.id, review, shown.item.revision),
      read: async () => ({ differences: (await readInventoryCheckSessionUnits(target.id)).units, branchId: target.branch_id }),
      approvedText: tr('inventory_check_count_approved', 'Count approved'),
    }, { branchName, t, tr, askToConfirm, askCauses: askSetCauses, setStock: body => adjustStock(body), canSet: !!open && canWriteToServer && rights.can('inventory', 'adjust'), notify, current })
    if (current()) reloadAll()
    if (current() && outcome.kind === 'refused' && outcome.code === 'inventory_check_count_changed' && !reopened) {
      notify(outcome.message, 'warning')
      await approveCount(target, true)
      return
    }
    if (current() && (outcome.kind === 'refused' || outcome.kind === 'unknown')) toastOrError(outcome)
  }
  const openTasks = tasks.board?.items.filter(item => item.status === 'open').length ?? 0
  const headerIssueBlocked = tasks.board && openTasks >= tasks.board.capabilities.maxOpenTasks ? openTasksLimitText(t, openTasks, tasks.board.capabilities.maxOpenTasks) : ''
  // Restore: the counts this device held for this view are judged once, against what the server knows now. A product counted after the draft was typed shows a different last-count time
  // (compared server to server, never with this device's clock): its draft is dropped. Off-page products are judged by one overlay read per page of ids.
  const judged = useRef(false)
  useEffect(() => {
    if (judged.current || !restored || !fresh || !listMode || !wiredRaw.current) return
    judged.current = true
    const entries = restored.entries
    const ids = Object.keys(entries).map(Number)
    if (!ids.length) return
    const latest = new Map<number, string | null | undefined>()
    const onPage = new Set<number>()
    for (const product of data?.items ?? []) { onPage.add(Number(product.id)); latest.set(Number(product.id), product.check_at ?? null) }
    const missing = ids.filter(id => !onPage.has(id))
    const chunk = Number.isSafeInteger(wiredRaw.current.list.overlay_ids) && (wiredRaw.current.list.overlay_ids as number) > 0 ? wiredRaw.current.list.overlay_ids as number : 100
    void (async () => {
      try {
        for (let start = 0; start < missing.length; start += chunk) {
          const answer = await readInventoryCheckOverlay<{ items?: Array<{ product_id: number; check?: { at?: string | null } | null }> }>({ branchId, ids: missing.slice(start, start + chunk), summary: false })
          for (const item of answer.items ?? []) latest.set(Number(item.product_id), item.check?.at ?? null)
        }
      } catch { /* a read that fails judges nothing: the counts stay, and Submit's own refusals decide */ }
      if (!current()) return
      const { dropped } = judgeRestored(entries, latest)
      // Only an entry still exactly as it was restored is dropped: a count typed meanwhile is never touched.
      if (dropped.length) setDrafts(previous => { const next = { ...previous }; for (const id of dropped) if (next[id] === entries[id]) delete next[id]; return next })
      if (ids.length > dropped.length && realRestore) notify(tr('inventory_check_draft_restored', 'Counts restored from this device.'), 'info')
      if (dropped.length) notify(tr('inventory_check_draft_dropped', 'Counts removed: {count}. They were counted again after you typed them.').replace('{count}', String(dropped.length)), 'info')
    })()
  }, [fresh, listMode])
  const issueEntry = section === 'products' && listMode && !issuing && !!branchId && data?.wired === true && access.canIssueTasks
    ? <button type="button" data-issue-entry className="btn-secondary inline-flex min-h-11 shrink-0 items-center gap-1 rounded-lg px-3 text-xs lg:min-h-10" disabled={controlsLocked} onClick={() => setIssuing(true)}><ClipboardPlus className="h-4 w-4" aria-hidden="true" />{tr('inventory_check_task_issue', 'Issue')}</button> : null
  const countAction = section !== 'sessions' && access.canCheck && !data?.simple ? <>
    {countBlocked ? <InfoHint text={countBlocked} label={countBlocked} /> : null}
    <button type="button" className="btn-primary inline-flex min-h-10 shrink-0 items-center gap-1 px-3 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-60" aria-disabled={countBlocked ? true : undefined}
      aria-label={countableIds.length ? `${countLabel} (${countableIds.length})` : countLabel} title={countBlocked || tr('inventory_check_count_tooltip', 'Count the products listed on this page')}
      onClick={() => { if (!countBlocked) void start() }}><Play className="h-4 w-4" aria-hidden="true" />{countLabel}
      {countableIds.length ? <span data-count-pill className="rounded-full bg-white/25 px-1.5 text-[10px] font-semibold leading-relaxed tabular-nums">{countableIds.length}</span> : null}</button>
  </> : null
  const viewOnly = <span className="inline-flex shrink-0 items-center">
    <span role="img" aria-label={t('view_only')} title={t('view_only')} className="inline-flex"><Eye className="h-4 w-4 text-gray-500 dark:text-gray-300" aria-hidden="true" /></span>
    <InfoHint text={tr('inventory_check_read_only_hint', 'You can view this session. Only its creator or an administrator can change it.')} label={tr('inventory_check_read_only_hint', 'You can view this session. Only its creator or an administrator can change it.')} />
  </span>
  // One line, never wrapped: leave, the ring and counts (the middle scrolls sideways if a name is long), then History / Close / Refresh.
  const sessionBar = <div className="flex min-w-0 flex-1 items-center gap-1" data-inventory-check-actions>
    <IconAction label={tr('inventory_check_leave_session', 'Leave session')} disabled={controlsLocked} onClick={() => { if (!selection.fromTasks) { onSelect({ branchId, sessionId: '' }); return } setSection('tasks'); toBoard() }}><ArrowLeft className="h-5 w-5" aria-hidden="true" /></IconAction>
    {session && fresh ? <div className="scroll-x-clean min-w-0 flex-1" data-inventory-check-session-bar>
      <div className="inline-flex items-center gap-2 align-middle text-xs">
        <ProgressRing progress={progress} t={t} />
        <SessionCounts progress={progress} t={t} />
        <span className="hidden shrink-0 text-gray-600 sm:inline dark:text-gray-300" data-session-details>{sessionDetails}</span>
        <span className="inline-flex shrink-0 sm:hidden"><InfoHint text={sessionDetails} label={tr('inventory_check_session_details', 'Session details')} /></span>
        {session.status === 'closed' ? <SessionStatusChip status="closed" t={t} /> : null}
        {!canEdit ? viewOnly : null}
      </div>
    </div> : <span className="h-4 min-w-0 flex-1 animate-pulse rounded bg-gray-200 dark:bg-zinc-700" aria-hidden="true" />}
    <IconAction label={t('history')} onClick={() => setHistoryPage(1)}><History className="h-5 w-5" aria-hidden="true" /></IconAction>
    {canEdit && fresh && session?.scope?.membership !== 'submission' ? <IconAction label={lifecycleAttempt.current ? t('retry') : session?.status === 'open' ? tr('inventory_check_close_session', 'Close session') : tr('inventory_check_resume_session', 'Resume session')}
      disabled={controlsLocked || !canWriteToServer || attempts.current.size > 0} onClick={() => { void lifecycle() }}>
      {lifecycleAttempt.current ? <RotateCcw className="h-5 w-5" aria-hidden="true" /> : session?.status === 'open' ? <Lock className="h-5 w-5" aria-hidden="true" /> : <Unlock className="h-5 w-5" aria-hidden="true" />}
    </IconAction> : null}
  </div>
  // The task view's bar: back to the board, the task's progress and picker (from the board read), and its actions. Submit stays the view's one labelled action.
  // Back from a task: the typed counts are written to this device now (the view is leaving, its autosave would not run in time) and the person is told so.
  function leaveTask() {
    const data = draftAuthority && isDraftAuthorityCurrent(draftAuthority) ? serializeCountDraft(draftsRef.current, submitAttempt.current) : null
    if (data && draftAuthority) { writeWorkDraft(draftAuthority.draftKey, data); notify(tr('inventory_check_counts_saved_device', 'Your counts are saved on this device.'), 'success') }
    toBoard()
  }
  const queryControls = (width: string) => <fieldset disabled={controlsLocked} className={`min-w-0 ${width}`} data-inventory-check-query-lock>
    <InventoryCheckControls query={query} onQueryChange={typeQuery} onQuerySubmit={submitQuery} searchRef={searchRef} scanLabelled={compact && !!sessionId && canCheckRows}
      filters={filters} onFiltersChange={changeFilters} onClear={clearFilters} fields={access.fields}
      inSession={!!sessionId} showStateFilter={statusFilter} limited={facetsLimited} wired={wiredNow} groupings={!sessionId && fresh ? data?.capabilities?.groupings : undefined} touch={taskView}
      days={dayChips} checkedOn={filters.checkedOn ?? ''} onCheckedOn={chooseDay} branches={branches} brands={data?.facets?.brands ?? wiredFacets?.brands} categories={data?.facets?.categories ?? wiredFacets?.categories} t={t}
      branchPick={sessionId || taskView || !wiredNow || branches.length < 2 ? undefined :<BranchPick applyOnClose branches={branches} value={chosenBranchIds(filters.branchId)} onChange={ids => changeFilters({ branchId: [...ids].sort((a, b) => a - b).join(',') })} t={t} className="max-w-[7.5rem] sm:max-w-none" />} />
  </fieldset>
  // A button of the task's sheet closes it, so the second tap of a double tap would land on the row underneath.
  // Beside the list another row can be pressed: one sheet at a time.
  const openSheet = (kind: 'task' | 'count', id: string) => { setDetailsId(kind === 'task' ? id : ''); setCountId(kind === 'count' ? id : '') }
  const leaveSheet = () => { countOpenDone(); setDetailsId(''); setCountId(''); swallowSecondTap('[data-inventory-check-task]', '[data-inventory-check-count]', '[data-inventory-check-row]') }
  // Inside a task: one bar with Back and "..." first, then the search; under it the task's own line (number, state, progress, who has it). Every task action is in the sheet "..." opens.
  const taskBar = <div className="flex min-w-0 flex-col gap-1" data-inventory-check-actions data-inventory-check-task-bar>
    {/* Below 1024 px the sales controls take their own row: beside Back and "..." they left the search no room on a phone. */}
    <div className="flex min-w-0 flex-col gap-1 lg:flex-row lg:items-center" data-beside-rows="">
      <div className="flex min-w-0 items-center gap-1 lg:w-[32rem]" data-task-bar-row>
        <IconAction label={t('back')} touch disabled={controlsLocked || tasks.busy} onClick={leaveTask}><ArrowLeft className="h-5 w-5" aria-hidden="true" /></IconAction>
        {taskRow ? <TaskMoreButton task={taskRow} t={t} onMore={() => setDetailsId(taskRow.id)} /> : null}
        {queryControls('flex-1 lg:max-w-[26rem]')}
      </div>
      {salesControls}
    </div>
    <div className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs" data-task-info>
      {taskRow ? <>
        <TaskNumber task={taskRow} />
        <TaskStateChip task={taskRow} t={t} />
        <ProgressRing figure={false} progress={{ total: taskRow.total, done: taskRow.done, issue: 0, unstarted: Math.max(0, taskRow.total - taskRow.done) }} t={t} />
        <span className="shrink-0 tabular-nums" data-task-progress-text>{progressOrAllText(t, taskRow)}</span>
        {taskRow.picked_up_by ? <TaskPicker name={taskRow.picked_up_by} mine={taskRow.mine} t={t} /> : null}
      </> : boardSettled ? (listTask ? <span className="inline-flex items-center gap-2" data-task-off-board>
        {listTask.status === 'closed' ? <TaskStateChip task={{ status: 'closed' }} t={t} /> : null}
        {typeof listTask.total === 'number' ? <span className="shrink-0 tabular-nums">{t('products')}: {listTask.total}</span> : null}
      </span> : null) : <span className="h-4 min-w-0 flex-1 animate-pulse rounded bg-gray-200 dark:bg-zinc-700" aria-hidden="true" />}
    </div>
  </div>
  // The page controls, drawn above the list and below it from the SAME state: one request per page step, the true total, no second fetch. Count sessions page exactly like products.
  // A page step keeps the pager where it is (the total and the place it had), so the button that was pressed keeps the keyboard focus while the page loads.
  const stepKey = JSON.stringify([{ ...(section === 'sessions' ? sessionParams : params), page: undefined }, section, groupWire])
  const heldPager = useRef({ step: '', total: 0, inHeader: false })
  if (fresh) heldPager.current = { step: stepKey, total: (section === 'sessions' ? sessions?.total : data?.total) ?? 0, inHeader: headerRow }
  const stepping = !fresh && heldPager.current.step === stepKey
  const pagerInHeader = stepping ? heldPager.current.inHeader : headerRow
  const pager = (fresh || stepping) && !taskBoard ? <fieldset disabled={controlsLocked} className="min-w-0" data-inventory-check-pager-lock><PaginationControls page={page} pageSize={pageSize} totalItems={heldPager.current.total}onPageChange={value => { if (!controlsLocked) { setPage(value); setScan(null) } }} onPageSizeChange={value => { if (!controlsLocked) { setPageSize(value); setPage(1); setScan(null) } }} t={t} compact /></fieldset> : null
  const pagerNode = (position: 'top' | 'bottom') => pager ? position === 'top' && !pagerInHeader && !taskView ?<div className="flex min-w-0 items-center justify-center gap-1"><div data-inventory-check-pager="top" className="min-w-0"><TopPager>{pager}</TopPager></div>{salesControls}</div>
    : <div data-inventory-check-pager={position} className="min-w-0">{position === 'top' ? <TopPager>{pager}</TopPager> : <>{pager}</>}</div> : null
  // A wide list draws its column header right on the rows, so there this line goes above the header, never between them.
  const branchHint = listMode && access.canCheck && !branchId && branches.length !== 1 && !issuingNow ? <p role="status" className="text-xs leading-relaxed text-gray-600 dark:text-gray-300" data-count-needs-branch>{selection.look ? tr('inventory_check_count_one_branch', 'Choose one branch to count.') : tr('inventory_check_count_blocked_branch', 'Choose a branch first.')}</p> : null
  // The context bar: where the person is (the one branch, or the open session) and what they can do from here.
  const selectionBar = !issuingNow && barShown && !taskClosed && !(taskView && !access.canWorkTasks) ? <InventoryCheckSelectionBar selectedCount={selectedIds.length} blocked={submitBlocked} busy={busy || !listMode}
    counting={access.canCheck && !!branchId} submitLabel={submitAttempt.current ? t('retry') : undefined} onClear={clearSelection} onSubmit={() => { void submit() }} t={t} /> : null
  const contextBar = <div className="flex min-w-0 flex-1 items-center gap-1" data-inventory-check-context>
    {sessionId ? sessionBar : <>
      {soleBranch ? <SoleBranchLabel name={soleBranch.name} label={t('branch')} className="min-w-0 flex-1 text-xs" /> : <span className="flex-1" />}
      {countAction}
      {issueEntry}
    </>}
  </div>

  return <div className="flex min-h-0 min-w-0 flex-1 flex-col">
    <HubSectionNav pageId="inventory" active={section} sections={[
      { id: 'products', label: t('inventory') }, ...(oneList ? [] : [{ id: 'sessions', label: t('inventory_check_sessions') }]), ...(tasksAllowed ? [{ id: 'tasks', label: t('inventory_check_tasks') }] : []),
    ]} onChange={id => { if (!busy && !createAttempt.current) { setSection(id as Section); setScan(null) } }}>
      <div className="page-scroll min-w-0 space-y-2 px-3 pb-3" data-inventory-check-page>
        {/* Pinned: dates (with the Stats chip), then search / scan / Filters beside the context bar, then the column header. Open stat cards scroll inside the cap. */}
        <div className={`sticky top-0 z-30 -mx-3 max-h-[calc(70*var(--app-vh))] min-w-0 space-y-1 overflow-y-auto bg-gray-50 px-3 pb-1 pt-2 dark:bg-gray-900 ${sheetHeader ? 'lg:!-mb-2 lg:pb-0' : ''}`} data-inventory-check-pinned>
          {taskBoard
            ? <><TasksHeader t={t} mine={sessionFilters.mine} onMine={mine => { countOpenDone(); setSessionFilters(previous => ({ ...previous, mine })) }} branches={branches} branchId={branchId || selection.look || ''} states={taskStates} onStates={setTaskStates} issue={access.canIssueTasks} issueBlocked={severalBoards ? tr('inventory_check_count_blocked_branch', 'Choose a branch first.') : headerIssueBlocked} busy={tasks.busy}
              onBranch={word => { countOpenDone(); onSelect({ branchId: word.includes(',') ? '' : word, sessionId: '', ...(word.includes(',') ? { look: word } : {}), ...(branches.length ? { knownBranches: branches } : {}) }) }}
              onIssue={() => { issueIntent.current = true; setSection('products') }} />
              <StatsRangeRow layout="scroll" compactRange range={sessionRange} t={t} onRangeChange={value => { countOpenDone(); setSessionRange(value) }} /></>
            : section === 'sessions'
            ? <StatsRangeRow layout="scroll" compactRange range={sessionRange} disabled={controlsLocked} t={t} onRangeChange={value => { if (!controlsLocked) { setSessionRange(value); setPage(1) } }}
              leading={<fieldset disabled={controlsLocked} className="min-w-0 shrink-0" data-inventory-check-query-lock>
                <InventoryCheckSessionFilterMenu value={sessionFilters} onChange={changeSessionFilters} approvals={sessions?.approvals === true || sessions?.count_approval === true} branches={branches} branchId={branchId} onBranchChange={id => changeFilters({ branchId: id })} onClear={clearFilters} t={t} />
              </fieldset>} />
            : <>
              {checkInfo && !tooLarge && !(wiredNow && statusFilter && filters.branchId) ? <StatsStrip layout="scroll" cards={cards} t={t} loading={loading || !fresh} /> : null}
              {checkInfo && !tooLarge && statusFilter && filters.branchId ? <ChipRail label={t('inventory_check_state')} multiple={wiredNow} data-inventory-check-status-rail>
                {statusChips.map(chip => <RailChip key={chip.value || 'all'} selected={chip.value ? isMultiActive(filters.checkState, chip.value) : filters.checkState === ''} disabled={controlsLocked} onClick={() => chooseCheckState(chip.value)}
                  badge={chip.count === undefined ? undefined : <span className="tabular-nums opacity-70">{chip.count}</span>}>{chip.label}</RailChip>)}
              </ChipRail> : null}
              {taskView ? taskBar : <div className="flex min-w-0 flex-col gap-1 lg:flex-row lg:items-center lg:gap-2" data-beside-rows="">
                {queryControls('lg:w-[26rem] lg:shrink-0')}
                {headerRow ? salesControls : null}
                <div className="flex min-w-0 items-center gap-1 lg:flex-1">{contextBar}{sessionId ? null : selectionBar}</div>
              </div>}
              {issuingNow ? <>
                {/* Issue by filter sends the chosen day, so a chosen day is always on screen here, with All beside it to clear it. The dates themselves are a choice in Filters. */}
                {filters.checkedOn && dayChips.length > 0 ? <InventoryCheckSelectionBar selectedCount={0} blocked="" busy={false} counting={false} days={dayChips} checkedOn={filters.checkedOn ?? ''} onCheckedOn={chooseDay} daysDisabled={controlsLocked || !fresh} onClear={() => {}} onSubmit={() => {}} t={t} /> : null}
                <InventoryCheckIssueBar pickedCount={picks.size} blocked={issueBlocked} busy={tasks.busy || busy} issueLabel={tasks.retrying === 'issue' ? t('retry') : undefined}
                onExit={() => { setIssuing(false); setPicks(new Set()) }} onClear={() => setPicks(new Set())} onIssue={() => { void issueTask() }} t={t} /></>
              : taskView || sessionId ? selectionBar : null}
              {pagerInHeader ? pagerNode('top') : null}
              {headerRow ? branchHint : null}
              {sheetHeader}
            </>}
        </div>
        {pagerInHeader ? null : pagerNode('top')}
        {writeError ? <p role="alert" className="ui-error"><Sentences text={writeError} /></p> : null}
        {headerRow ? null : branchHint}
        {taskView && taskRow?.status === 'closed' && !taskClosedBySelf.current ? <p role="status" className="text-xs leading-relaxed text-amber-800 dark:text-amber-200" data-task-status-line="closed">{tr('inventory_check_error_task_closed', 'This task is already closed.')}</p> : null}
        {taskView && tasks.handedBack && taskRow?.status === 'open' ? <p role="status" className="text-xs leading-relaxed text-amber-800 dark:text-amber-200" data-task-status-line="handed-back"><Sentences text={tr('inventory_check_task_handed_back', 'This task was handed back. Your counts are kept.')} /></p> : null}
        {section === 'tasks' && tasks.refusal ? <p role="alert" className="ui-error" data-tasks-refusal><Sentences text={tasks.refusal} /></p> : null}
        {section === 'tasks' && tasks.failed ? <TasksReadError text={tr('inventory_check_load_failed', 'Inventory not loaded. Try again.')} retry={t('retry')} onRetry={() => { void tasks.refresh() }} /> : null}
        {wiredNow && fresh && changedIds.length ? <div role="status" className="flex items-center justify-between gap-2 text-xs leading-relaxed text-amber-800 dark:text-amber-200" data-inventory-check-changed-elsewhere>
          <span className="min-w-0 break-words"><Sentences text={tr('inventory_check_changed_elsewhere', 'Changed on another device. Tap to refresh.')} /> ({changedIds.length})</span>
          <button type="button" className="btn-secondary inline-flex min-h-8 shrink-0 items-center gap-1 px-2 text-xs" disabled={controlsLocked} onClick={() => { void refreshChanged(changedIds) }}><RotateCcw className="h-4 w-4" aria-hidden="true" />{t('refresh')}</button>
        </div> : null}
        {error || sessionError ? <div role="alert" className={`${loadErrorClass(error || sessionError)} flex items-center justify-between gap-2`}>
          <span className="min-w-0 break-words"><Sentences text={error || sessionError} /></span>
          <IconAction label={t('retry')} onClick={reloadAll}><RotateCcw className="h-4 w-4" aria-hidden="true" /></IconAction>
        </div> : null}
        {sessionId && fresh && approval && session?.scope?.membership === 'submission'
          ? <Suspense fallback={null}><InventoryCheckApprovalPanel approval={approval} items={items} branchId={Number(session.branch_id)} canDecide={canDecide} canClose={canClose} busy={busy} refused={refusedLines} lineErrors={lineErrors} t={t}
            onApprove={choices => { void decideApproval('approve', undefined, choices) }} onReject={() => { void decideApproval('reject') }} onClose={() => { void decideApproval('close') }}
            onAccept={(productId, choices) => { void decideApproval('approve', [productId], choices) }} onModify={(productId, figures) => decideLine({ productId, action: 'modify', ...figures })}
            onRejectLine={productId => { void decideLine({ productId, action: 'reject' }) }} onReopen={productId => { void decideLine({ productId, action: 'reopen' }) }} /></Suspense> : null}
        {sessionId && fresh && session?.review && !session.review.task_open && (!approval || countRecountable({ approval, review: session.review }))
          ? <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs" data-count-approval={session.review.state}>
            {approval ? null : <ApprovalChip status={session.review.state === 'waiting' ? 'pending' : 'approved'} t={t} />}
            {!approval && session.review.state === 'waiting' && session.review.can_approve
              ? <button type="button" className="btn-primary inline-flex min-h-11 items-center gap-1 px-3 text-xs lg:min-h-10" disabled={busy || tasks.busy || !canWriteToServer} onClick={() => { void approveCount(session) }}><Check className="h-4 w-4" aria-hidden="true" />{tr('inventory_check_task_approve', 'Approve')}</button> : null}
            {countRecountable({ approval, review: session.review })
              ? <button type="button" data-task-action="recount" className="btn-secondary inline-flex min-h-11 items-center gap-1 px-3 text-xs lg:min-h-10" disabled={busy || tasks.busy || !canWriteToServer} onClick={() => { void recountCount(session) }}><Undo2 className="h-4 w-4" aria-hidden="true" />{tr('inventory_check_task_release', 'Hand back')}</button> : null}
          </div> : null}
        {!taskBoard && !fresh && !error && !sessionError ? <ListSkeleton loadingText={t('loading')} /> : null}
        {taskBoard ? (!boardWord ? !branches.length ?(taskBranchesFailed ? <TasksReadError text={tr('inventory_check_load_failed', 'Inventory not loaded. Try again.')} retry={t('retry')} onRetry={() => { setTaskBranchesFailed(false); setTaskBranchesTry(value => value + 1) }} />
          : taskBranches ? <p role="status" className="text-xs leading-relaxed text-gray-600 dark:text-gray-300" data-inventory-check-empty="tasks">{tr('inventory_check_tasks_empty', 'No count tasks.')}</p> : <ListSkeleton loadingText={t('loading')} />)
          : <div className="min-w-0 space-y-2" data-tasks-choose-branch>
          <p role="status" className="text-xs leading-relaxed text-gray-600 dark:text-gray-300">{tr('inventory_check_count_blocked_branch', 'Choose a branch first.')}</p>
          {branches.length > 1 ? <ChipRail label={t('branch')}>{branches.map(branch => <RailChip key={branch.id} selected={false} onClick={() => onSelect({ branchId: String(branch.id), sessionId: '', knownBranches: branches })}>{branch.name}</RailChip>)}</ChipRail> : null}
        </div>
          : tasks.board ? <><InventoryCheckTasksList board={tasks.board} t={t} deviceCounts={draftCountOfTask} openId={sheetTask?.id || sheetCount?.id} canWork={access.canWorkTasks} busy={tasks.busy}
            onPickup={task => { void pickupTask(task) }} onApprove={task => { void approveTask(task) }} onRelease={task => { void releaseTask(task) }} onRecount={task => { void recountTask(task) }} onDetails={task => openSheet('task', task.id)}
            states={taskStates} branchName={severalBoards ? id => branches.find(branch => branch.id === id)?.name : undefined} countBranch={countBranchName} counts={outside}onCountOpen={count => openSheet('count', count.id)} onCountApprove={count => { void approveCount(count) }} onCountRecount={count => { void recountCount(count) }} />{!taskStates || isMultiActive(taskStates, 'closed') ? <InventoryCheckTasksPager board={{ closed: closedPages }} t={t} onPage={tasks.setClosedPage} /> : null}</>
            : tasks.failed || tasks.off || tasks.refusal ? null : <ListSkeleton loadingText={t('loading')} />)
          : section === 'sessions' ? (fresh && sessions?.items.length ? <InventoryCheckSessionsList items={sessions.items} t={t} onOpen={item => {
            // A pickup holds no items: its row opens the task it is for, never a session sheet.
            if (item.scope?.membership === 'pickup') { setSection('tasks'); onSelect({ branchId: String(item.branch_id), sessionId: '', taskId: item.task?.id ?? String(item.scope.task) }); return }
            setSection('products'); onSelect({ branchId: String(item.branch_id), sessionId: item.id, creatorName: item.creator_name ?? null })
          }} onOpenTask={entry => { setSection('tasks'); onSelect({ branchId: String((entry.pickup ?? entry.latest).branch_id), sessionId: '', taskId: entry.taskId }) }} /> : null)
          : listMode ? (grouping
            ? <Suspense fallback={<InventoryCheckListRows {...listRowProps} />}><GroupedList {...listRowProps} grouping={grouping} collapsed={collapsed} onToggle={toggleGroup} /></Suspense>
            : <InventoryCheckListRows {...listRowProps} />)
          : <InventoryCheckRows key={scopeKey} products={visibleProducts} observations={observations} errors={rowErrors} adornments={adornments} frozen={frozen} pending={Object.fromEntries(visibleProducts.map(product => [String(product.id), savingId === Number(product.id)]))} locked={busy}
            canCheck={canCheckRows} inSession={!!sessionId} sheetHeader="external" reasonSuggestions={savedReasons.map(reason => reason.label)} focusRequest={focusRequest} onCommitted={onCommitted}
            {...rowProps} onEditingChange={onEditingChange} onSave={save} />}
        {section !== 'sessions' && unavailableProducts.length ? <InventoryCheckRows products={unavailableProducts} observations={observations} adornments={unavailableAdornments} canCheck={false} inSession={!!sessionId} {...rowProps} onSave={() => { throw new Error('This original session product is unavailable.') }} /> : null}
        {loadedNothing ? <div className="flex min-w-0 flex-col items-center gap-2 py-6 text-center text-xs text-gray-500" data-inventory-check-empty={section}>
          <p className="break-words leading-relaxed">{section === 'sessions' ? (sessionFiltersActive ? tr('inventory_check_sessions_no_match', 'No count sessions match these filters.') : tr('inventory_check_sessions_empty', 'No count sessions yet.'))
            : scanMissed ? (sessionId ? tr('inventory_check_scan_not_in_session', 'Not in this session.') : tr('inventory_check_scan_no_match', 'No product with this code.'))
                : tr('inventory_check_empty', 'No matching products.')}</p>
          {(section === 'sessions' ? sessionFiltersActive : filtersActive) ? <button type="button" className="btn-secondary inline-flex min-h-10 items-center gap-1 px-3 text-xs" disabled={controlsLocked} onClick={clearFilters}><X className="h-4 w-4" aria-hidden="true" />{t('clear')}</button>
            : section === 'sessions' && access.canCheck ? <button type="button" className="btn-primary inline-flex min-h-10 items-center gap-1 px-3 text-xs" title={tr('inventory_check_count_tooltip', 'Count the products listed on this page')} onClick={() => setSection('products')}><Play className="h-4 w-4" aria-hidden="true" />{tr('inventory_check_start_page', 'Count')}</button> : null}
        </div> : null}
        {pagerNode('bottom')}
        {detailNow && fresh ? <Suspense fallback={null}><InventoryCheckDetail product={detailNow} covered={confirmDialog !== null} onScan={(code, origin) => { setDetail(null); setGunScan({ code, token: ++scanSeq.current, origin }) }} count={selecting && !issuingNow && !sessionId && !detailNow.is_group && detailNow.checkable !== false ? {
          draft: drafts[String(detailNow.id)], lotCounts: lotCountsOn && !!branchId, loadLots, canViewCounts, locked: busy || !!submitAttempt.current, focus: countFocus, refused: !!rowRefusals[String(detailNow.id)], needReason: needReason.get(String(detailNow.id)), error: writeError === errorBefore ? '' : writeError,
          onCount: draftHandlers.onCount, onCause: draftHandlers.onCause, onConfirmMoved: draftHandlers.onConfirmMoved, onLotCount: draftHandlers.onLotCount, onClear: draftHandlers.onClear, onClearLots: draftHandlers.onClearLots,
          onSet: lotCountsOn && directSetOn ? setFromRow : undefined, onAdvance: () => setAdvanceRequest(previous => ({ id: detailNow.id, token: (previous?.token ?? 0) + 1 })) } : undefined} observation={observations[String(detailNow.id)]} unavailable={unavailableIds.has(String(detailNow.id))} fields={access.fields} priceText={access.fields.price ? priceText : undefined} promotionRules={data?.promotionRules} exchangeRate={exchangeRate} fmtUSD={fmtUSD} fmtKHR={fmtKHR} navigateTo={navigateTo} t={t} onClose={() => setDetail(null)}
          onFixStock={fixOpening ? () => openFixStock(fixOpening) : undefined}
          onAdjustStock={canWriteToServer && rights.can('inventory', 'adjust') && !detailNow.is_group && !unavailableIds.has(String(detailNow.id)) ? () => { void openAdjustStock(detailNow) } : undefined}
          onOpenRequest={offered && !selection.look && detail.check_pending === true && pendingSessionOf(detail) && detail.check_branch_id != null ?() => openRequest(String(detail.check_branch_id), String(pendingSessionOf(detail))) : undefined}
          onSales={offered && rights.can('sales', 'view') ? () => { queueReportsFocus(productSalesFocus(detail.name)); navigateTo('sales', hubAnchor('sales', 'reports')) } : undefined} /></Suspense> : null}
        {costFor && access.fields.cost ? <Suspense fallback={null}><CostCalculationFloat productId={costFor.id} productName={costFor.name} onClose={() => setCostFor(null)} fmtUSD={value => fmtUSD(value)} fmtKHR={value => fmtKHR(value)} t={(key, fallback) => tr(key, fallback)} /></Suspense> : null}
        {historyPage !== null ? <Suspense fallback={null}><InventoryCheckHistoryFloat page={historyPage} history={history} error={historyError} onPage={setHistoryPage} onRetry={() => setHistoryReload(value => value + 1)} onClose={() => { setHistoryPage(null); setHistoryTarget('') }} t={t} /></Suspense> : null}
        {fixStock ? <Suspense fallback={null}><FastStockInModal
          branchOptions={branches.map(branch => ({ value: String(branch.id), label: branch.name }))} defaultBranchId={fixStock.branchId} initialMode="set" lockMode="set" initialHeader={{ branchId: String(fixStock.branchId) }}
          initialLines={[{ mode: 'set', quantity: fixStock.quantity, reason: fixStock.reason, ...fixStock.requestId ? { requestId: fixStock.requestId } : {}, product: fixStockCandidate(fixStock, branches.find(branch => branch.id === fixStock.branchId)?.name ?? null) }]}
          tr={(key: string, fallback?: string) => tr(key, fallback ?? key)} notify={notify} onClose={() => { setFixStock(null); releaseEchoes() }} onDone={() => stockSaved(Number(fixStock.product.id))} /></Suspense> : null}
        {adjusting ? <Suspense fallback={null}><FastStockInModal
          branchOptions={branches.map(branch => ({ value: String(branch.id), label: branch.name }))} defaultBranchId={adjusting.branchId} initialMode="set" initialHeader={adjusting.branchId ? { branchId: String(adjusting.branchId) } : undefined}
          initialProduct={adjusting.product} oneProduct exchangeRate={exchangeRate}
          tr={(key: string, fallback?: string) => tr(key, fallback ?? key)} notify={notify} onClose={() => { setAdjusting(null); releaseEchoes() }} onDone={() => stockSaved(Number(adjusting.product.id))} /></Suspense> : null}
        {sheetTask ? <InventoryCheckTaskDetailsSheet key={sheetTask.id} task={sheetTask} t={t} compact={compact} busy={tasks.busy || controlsLocked} inTask={taskView && sheetTask.id === taskId}
          canWork={access.canWorkTasks} canIssue={tasks.board?.capabilities.issue === true} seeStock={access.fields.stock} onClose={() => { countOpenDone(); setDetailsId('') }}
          onOpen={() => { leaveSheet(); onSelect({ branchId: String(sheetTask.branch_id), sessionId: '', taskId: sheetTask.id }) }} onApprove={task => { leaveSheet(); void approveTask(task) }}
          onPickup={() => { leaveSheet(); void pickupTask(sheetTask) }} onRelease={() => { leaveSheet(); void releaseTask(sheetTask) }} onRecount={task => { leaveSheet(); void recountTask(task) }} onCountHistory={id => { leaveSheet(); setHistoryTarget(id); setHistoryPage(1) }} onCloseTask={() => { leaveSheet(); void closeTask(sheetTask) }} /> : null}
        {sheetCount ? <InventoryCheckCountDetailsSheet key={sheetCount.id} count={sheetCount} t={t} compact={compact} busy={tasks.busy || controlsLocked} onClose={() => { countOpenDone(); setCountId('') }}
          onOpen={() => { leaveSheet(); setSection('products'); onSelect({ branchId: String(sheetCount.branch_id), sessionId: sheetCount.id, creatorName: sheetCount.creator_name ?? null, fromTasks: true }) }}
          onApprove={() => { leaveSheet(); void approveCount(sheetCount) }} onRecount={() => { leaveSheet(); void recountCount(sheetCount) }} onHistory={() => { leaveSheet(); setHistoryTarget(sheetCount.id); setHistoryPage(1) }} /> : null}
        {confirmDialog}
        {setCausesDialog}
        {recountDialog}
      </div>
    </HubSectionNav>
  </div>
}
