import Sentences from '../shared/Sentences.tsx'
import { useCallback, useEffect, useRef, useState } from 'react'
import EntityLink from '../shared/EntityLink.tsx'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import ConfirmDialog from '../shared/ConfirmDialog'
import ReviewMergeDialog from './ReviewMergeDialog.tsx'
import { MessageChips } from './MessageControls.tsx'
import PaginationControls, { TopPager } from '../shared/PaginationControls.tsx'
import { getMessageRequests, sendBackRequest, sendRequestAgain, withdrawRequest, type MessageScope } from './messageRequests.ts'
import { getHubDestinations, hubAnchor } from '../shared/hubNavigation.ts'
import { REVIEW_TIER_KEYS } from '../../utils/permissions.ts'
import { entityFieldLabel, entityFieldValue, reviewSummaryText } from '../../utils/entityRecords.ts'
import { buildAuditFieldDiff } from '../../utils/auditLogFieldDiff.ts'
import type { WaitingDiscount } from '../../api/discountRequestTransport.ts'
import { discountOutcomeText } from '../../utils/discountRequestText.ts'
import { priceText } from '../../utils/pricing.ts'
import { saleLinkTarget } from '../sales/salesFocus.ts'
import ApprovalCard from '../shared/ApprovalCard.tsx'
import { useNoApprovalPopups } from '../shared/waitingApprovals.ts'
import AuditFieldDiffLine from '../utils-settings/AuditFieldDiffLine.tsx'
import { fmtDateTime24, parseServerTimestampMs } from '../../utils/formatters.ts'
import CheckCircle2 from 'lucide-react/dist/esm/icons/check-circle-2.js'
import ClipboardCheck from 'lucide-react/dist/esm/icons/clipboard-check.js'
import CornerUpLeft from 'lucide-react/dist/esm/icons/corner-up-left.js'
import Send from 'lucide-react/dist/esm/icons/send.js'
import XCircle from 'lucide-react/dist/esm/icons/x-circle.js'
import { useApp as useAppHook, useSync as useSyncHook } from '../../AppContext.tsx'
import { useIsPageActive } from '../shared/pageActivity'
import {
  beginTrackedRequest,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import { beginKeyedAction, finishKeyedAction } from '../../utils/actionGuards.ts'
import {
  type ReviewMergePreview,
  REVIEW_REASON_MAX_LENGTH,
  isBranchReviewUpdate,
  localizeBranchReviewError,
  reviewApprovalRefusalText,
  reviewMergePreview,
  reviewRejectReasonRefusalText,
  reviewStaleDecision,
  reviewStaleDecisionText,
} from '../../api/branchRuleErrors.ts'
import { cacheInvalidate } from '../../api/http.ts'
import { captureActorReadScope, isActorReadScopeCurrent } from '../../api/actorReadScope.ts'
import { isConfirmedProductCreateApproval, isProductCreateReviewState } from '../../utils/productCreateOutcome.ts'
import {
  approvePendingAction,
  approveProductCreatePendingAction,
  reconcileProductCreatePendingAction,
  getPendingActions as getPendingActionsRequest,
  rejectPendingAction,
  type ApprovePendingActionResult,
  type PendingActionRow,
  type PendingActionStatus,
} from '../../api/reviewQueueTransport.ts'

type TranslateFn = (key: string) => string | undefined
type NotifyFn = (message: unknown, type?: string, duration?: number) => void

interface ReviewAppContextValue {
  t: TranslateFn
  notify: NotifyFn
  fmtUSD?: (value: unknown) => string
  getPermissionTier: (key: string) => string
  can: (key: string, action: string) => boolean
  hasPermission: (key: string) => boolean
  navigateTo: (page: string, anchor?: string) => void
  user?: { id?: number | string | null } | null
}

interface ReviewSyncContextValue {
  syncChannel?: {
    channel?: string
    ts?: unknown
  } | null
}

const useApp = useAppHook as unknown as () => ReviewAppContextValue
const useSync = useSyncHook as unknown as () => ReviewSyncContextValue

const REVIEW_LOAD_TIMEOUT_MS = 12000
const REVIEW_MUTATION_TIMEOUT_MS = 12000

type StatusFilter = PendingActionStatus | 'all'

// The reason dialog's state: the request, what is done with it (rejected, sent back, or withdrawn by the person who asked), the
// reason typed so far, and the Worker's refusal of that reason (reason_too_long / invalid_reason) once sent, shown beside the field.
type RejectDraft = { row: PendingActionRow; reason: string; refusal: string; kind: 'reject' | 'back' | 'withdraw' }
// The merge dialog's state (REVQ-A): a queued rename that now matches an existing product is approved by merging it, once the
// approver has seen the kept product and confirmed it. The preview comes from the Worker's refusal of the unconfirmed approval.
type MergeDraft = { row: PendingActionRow; preview: ReviewMergePreview }

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '--'
  // The queue's stamps are D1's UTC with no offset: validate with the shared parser and pass the raw stamp to the shared
  // formatter, which states it in the business zone (a bare new Date(value) would read it in the device zone).
  if (Number.isNaN(parseServerTimestampMs(value))) return String(value)
  // Shared dd/mm/yyyy 24-hour formatter -- the old en-US call without
  // hour12:false rendered 12-hour AM/PM (Part-77 finding).
  return fmtDateTime24(value)
}

function reviewPayload(row: PendingActionRow): Record<string, unknown> {
  try {
    const value = JSON.parse(row.payload_json || '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.kind === 'product.remove.pending') return {}
    // `seen` (the values the requester saw) and `restore` are how the edit is checked, not fields it changes.
    return Object.fromEntries(Object.entries(value).filter(([key]) => !key.startsWith('_') && !['offline_owner', 'seen', 'restore'].includes(key)))
  } catch { return {} }
}

function reviewDestination(row: PendingActionRow): { page: string; section: string } | null {
  if (row.section === 'products') return { page: 'products', section: 'products' }
  if (row.section === 'inventory') return { page: 'products', section: 'products' }
  if (row.section === 'branches') return { page: 'branches', section: 'overview' }
  if (row.section === 'fees' || row.section === 'returns') return { page: 'sales', section: row.section }
  if (row.section === 'contacts') return { page: 'contacts', section: row.entity_type === 'supplier' ? 'suppliers' : row.entity_type === 'delivery_contact' ? 'delivery' : 'customers' }
  return null
}

function statusBadgeClass(status: PendingActionStatus): string {
  if (status === 'approved') return 'bg-green-50 text-green-700 dark:bg-green-950/40 dark:text-green-300'
  if (status === 'rejected') return 'bg-red-50 text-red-600 dark:bg-red-950/40 dark:text-red-300'
  if (status === 'ended') return 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-300'
  return 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300'
}

const MESSAGES_A_PAGE = 30

/** `messages` is Notes > Messages: the same cards and answers, over For me / Mine / All, 30 a page. `returned`: how many of my requests were sent back to me. */
export default function ReviewQueue({ messages = false, returned = 0 }: { messages?: boolean; returned?: number }) {
  const { t, notify, getPermissionTier, can, hasPermission, navigateTo, user, fmtUSD } = useApp()
  // Part 557 slice 5: 'review' is a view-tier section. A View-only grant reads
  // the pending queue but Approve/Reject are hidden here and refused by the
  // backend (both re-check strict hasPermission('review')). Full only.
  const canReview = getPermissionTier('review') === 'full'
  const { syncChannel } = useSync()
  const isActive = useIsPageActive(messages ? 'notes' : 'review')
  const canRead = getPermissionTier('review') !== 'none'
  const scopes: MessageScope[] = !canRead ? ['mine'] : canReview ? ['for_me', 'mine', 'all'] : ['mine', 'all']
  const tr = useCallback((key: string, fallback: string): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }, [t])

  const [rows, setRows] = useState<PendingActionRow[]>([])
  const [loading, setLoading] = useState(true)
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('open')
  const [sectionFilter, setSectionFilter] = useState('')
  const [pickedScope, setScope] = useState<MessageScope | null>(null)
  const scope = pickedScope && scopes.includes(pickedScope) ? pickedScope : canReview ? 'for_me' : canRead ? 'all' : 'mine'
  const [pageNumber, setPageNumber] = useState(1)
  const [hasMore, setHasMore] = useState(false)
  // Where a new discount request stands in the list, no pop-up lies over it.
  const showsNewRequests = messages ? scope === 'for_me' && pageNumber === 1 : ['open', 'all'].includes(statusFilter) && ['', 'pos'].includes(sectionFilter)
  useNoApprovalPopups(showsNewRequests ? messages ? 'notes' : 'review' : null)
  const [expandedId, setExpandedId] = useState<number | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [rejectDraft, setRejectDraft] = useState<RejectDraft | null>(null)
  // The one line a person types back beside "Send again", by request.
  const [answers, setAnswers] = useState<Record<number, string>>({})
  const [mergeDraft, setMergeDraft] = useState<MergeDraft | null>(null)

  const loadRequestRef = useRef(0)
  const actionRef = useRef<Set<string>>(new Set())
  const productReviewEpochRef = useRef(0)

  // `fresh` clears the read cache first. A refusal that says the queue is out of date (reviewStaleDecision) did
  // not go through the write path that normally clears it, and a cached list would show the same dead row again.
  const load = useCallback(async (silent = false, fresh = false) => {
    if (fresh) cacheInvalidate('review')
    const actorScope = captureActorReadScope('review')
    const requestId = beginTrackedRequest(loadRequestRef)
    if (!silent) setLoading(true)
    setLoadError(null)
    try {
      const response = await withLoaderTimeout(
        (): Promise<{ data: PendingActionRow[]; has_more?: boolean }> => messages ? getMessageRequests(scope, pageNumber) : getPendingActionsRequest({
          status: statusFilter,
          section: sectionFilter || undefined,
        }),
        'review:list',
        REVIEW_LOAD_TIMEOUT_MS,
      )
      if (!isTrackedRequestCurrent(loadRequestRef, requestId) || !isActorReadScopeCurrent(actorScope, false)) return
      if (messages && pageNumber > 1 && !response?.data?.length) { setPageNumber(pageNumber - 1); return }
      setRows(response?.data || [])
      setHasMore(response?.has_more === true)
    } catch (error) {
      if (!isTrackedRequestCurrent(loadRequestRef, requestId) || !isActorReadScopeCurrent(actorScope, false)) return
      setLoadError(error instanceof Error ? error.message : String(error || ''))
    } finally {
      if (isTrackedRequestCurrent(loadRequestRef, requestId) && isActorReadScopeCurrent(actorScope, false)) {
        setLoading(false)
        setHasLoadedOnce(true)
      }
    }
  }, [statusFilter, sectionFilter, messages, scope, pageNumber])
  // After an answer: the list that is chosen by then, not the one the answer started from.
  const loadRef = useRef(load)
  loadRef.current = load
  const reload = (fresh = false) => loadRef.current(true, fresh)

  useEffect(() => {
    if (!isActive) return
    void load()
  }, [isActive, load])

  useEffect(() => {
    if (!isActive || !syncChannel?.channel) return
    if (syncChannel.channel === 'pendingActions' || syncChannel.channel === 'users') void load(true)
  }, [isActive, load, syncChannel?.channel, syncChannel?.ts])

  useEffect(() => () => {
    invalidateTrackedRequest(loadRequestRef)
    productReviewEpochRef.current++
  }, [])

  // The reject dialog goes with the page, and Escape closes it: ConfirmDialog leaves Escape to its host
  // (useConfirmDialog answers it for the awaitable form; this dialog holds state, so the same lives here).
  useEffect(() => {
    if (!isActive) { setRejectDraft(null); setMergeDraft(null) }
  }, [isActive])
  // N12: the server (POST /review/:id/approve) refuses self-approval and a reviewer
  // without Full access to the request's section, with these codes. Mirrored here so the
  // Approve button is not offered where the answer is known, and so a refusal that does
  // arrive is explained in the user's language instead of surfacing as a bare 403.
  const refusalText = (code: unknown, section: string): string | null => reviewApprovalRefusalText(code, section, (key) => tr(key, ''))
  const approveRefusalCode = (row: PendingActionRow): string | null => {
    if (row.requested_by != null && user?.id != null && Number(row.requested_by) === Number(user.id)) return 'review_self_approval'
    if (getPermissionTier(row.section) !== 'full') return 'review_section_full_required'
    return null
  }

  const sectionOptions = ['', ...REVIEW_TIER_KEYS].sort((a, b) => Number(b === sectionFilter) - Number(a === sectionFilter))
  const statusOptions = (['open', 'approved', 'rejected', 'all'] as StatusFilter[]).sort((a, b) => Number(b === statusFilter) - Number(a === statusFilter))

  const handleProductCreateApprove = async (row: PendingActionRow) => {
    const pendingId = row.id
    const actorScope = captureActorReadScope('review')
    const epoch = productReviewEpochRef.current
    if (!beginKeyedAction(actionRef, pendingId)) return
    const current = () => epoch === productReviewEpochRef.current && isActorReadScopeCurrent(actorScope, false)
    const unconfirmed = () => tr('product_create_approval_unconfirmed', 'The approval result could not be confirmed. Refresh the review queue before retrying this same request.')
    let confirmed = false
    const publish = async (status: 'approved' | 'rejected') => {
      if (!current() || confirmed) return
      confirmed = true
      notify(status === 'approved' ? tr('pending_action_approved', 'Approved -- the change has been applied') : tr('pending_action_rejected', 'Rejected'), status === 'approved' ? 'success' : 'info')
      await reload()
    }
    let reconciliation: Promise<void> | null = null
    const reconcile = (failure?: unknown): Promise<void> => {
      if (reconciliation) return reconciliation
      reconciliation = (async () => {
        if (!current() || confirmed) return
        let response: Awaited<ReturnType<typeof reconcileProductCreatePendingAction>> | undefined
        try { response = await reconcileProductCreatePendingAction(pendingId, actorScope) } catch {}
        if (!current() || confirmed) return
        if (isProductCreateReviewState(pendingId, response?.data, 'approved')) await publish('approved')
        else if (isProductCreateReviewState(pendingId, response?.data, 'rejected')) await publish('rejected')
        else {
          const refusal = reviewApprovalRefusalText((failure as { code?: string } | undefined)?.code, row.section, (key) => tr(key, ''), (failure as { permission?: unknown } | undefined)?.permission)
          notify(refusal ? refusal : (failure as { code?: string } | undefined)?.code === 'receiving_branch_inactive'
            ? tr('receiving_branch_inactive', 'This branch is inactive. Choose an active branch for new stock. Previously submitted lines keep their original branch.')
            : unconfirmed(), 'error')
          await reload()
        }
      })().finally(() => { reconciliation = null })
      return reconciliation
    }
    setBusyId(pendingId)
    const physical = (async () => {
      try {
        let response: unknown
        let failure: unknown
        try { response = await approveProductCreatePendingAction(pendingId, actorScope, row.updated_at) } catch (error) { failure = error }
        if (!current()) return
        cacheInvalidate('products')
        if (isConfirmedProductCreateApproval(pendingId, response)) await publish('approved')
        else await reconcile(failure)
      } finally {
        finishKeyedAction(actionRef, pendingId)
        if (current()) setBusyId(id => id === pendingId ? null : id)
      }
    })()
    try { await withLoaderTimeout(physical, 'review:approve', REVIEW_MUTATION_TIMEOUT_MS) } catch {
      if (current() && !confirmed) {
        cacheInvalidate('products')
        await reconcile()
      }
    }
  }

  const handleApprove = async (row: PendingActionRow, confirmMergeInto?: number, confirmFingerprint?: string) => {
    if (!canReview) { notify(tr('perm_view_only_generic', 'View access: you do not have permission to make this change.'), 'error'); return }
    if (row.section === 'products' && row.action_type === 'create' && row.entity_type === 'product') {
      await handleProductCreateApprove(row)
      return
    }
    if (!beginKeyedAction(actionRef, row.id)) return
    setBusyId(row.id)
    try {
      const response: ApprovePendingActionResult = await withLoaderTimeout(
        () => approvePendingAction(row.id, confirmMergeInto, confirmFingerprint, row.updated_at),
        'review:approve',
        REVIEW_MUTATION_TIMEOUT_MS,
      )
      if (isBranchReviewUpdate(row) && (!response?.success || response.data?.id !== row.id || response.data?.status !== 'approved')) {
        throw Object.assign(new Error('The result could not be confirmed. Retry the same approval request.'), { code: 'unknown_outcome' })
      }
      notify(tr('pending_action_approved', 'Approved -- the change has been applied'), 'success')
      // A merge keeps the kept product's own values: say which queued changes it did not apply, so they can be made there.
      const unapplied = Array.isArray(response?.rest_unapplied) ? response.rest_unapplied : []
      if (response?.merged_into && unapplied.length) {
        const fields = unapplied.map((field) => entityFieldLabel(field, tr)).join(', ')
        notify(tr('review_merge_rest_unapplied', 'The products were merged, but these changes could not be saved on the kept product: {fields}. Edit the kept product to apply them.').replace('{fields}', fields), 'warning')
      }
      await reload()
    } catch (error) {
      // The Worker merges only into a product the approver has confirmed: its refusal carries the merge to review, which
      // opens the dialog; confirming sends this approval again naming exactly that product.
      const mergePreview = reviewMergePreview(error)
      if (mergePreview) {
        setMergeDraft({ row, preview: mergePreview })
        return
      }
      // The request changed under the reviewer or was decided by someone else. Say which, and re-read
      // the queue from the server so the row is not left on screen with live buttons.
      const stale = reviewStaleDecision(error)
      if (stale) {
        notify(reviewStaleDecisionText(stale, (key) => tr(key, '')), 'warning')
        await reload(true)
        return
      }
      // Every other refusal the Worker codes (self-approval, a missing grant and which one, no approval rule, ...) reads
      // in the operator's language; anything uncoded keeps its own text.
      const detail = error as { code?: unknown; permission?: unknown } | null
      notify(reviewApprovalRefusalText(detail?.code, row.section, (key) => tr(key, ''), detail?.permission) ?? localizeBranchReviewError(row, error, (key) => tr(key, '')), 'error')
    } finally {
      finishKeyedAction(actionRef, row.id)
      setBusyId(null)
    }
  }

  // Reject asks for its optional reason in the shared compact dialog (the browser's prompt() could neither be
  // translated, nor show a counter, nor be capped). The dialog renders its real content -- the request, its status
  // before and after, and the reason field with its counter -- from first paint.
  const handleReject = (row: PendingActionRow, kind: 'reject' | 'back' = 'reject') => {
    if (!canReview) { notify(tr('perm_view_only_generic', 'View access: you do not have permission to make this change.'), 'error'); return }
    setRejectDraft({ row, reason: '', refusal: '', kind })
  }

  // The person who asked answers a request that was sent back: send it again, or drop it.
  const answerOwn = async (row: PendingActionRow, send: () => Promise<unknown>, done: string) => {
    if (!beginKeyedAction(actionRef, row.id)) return
    setBusyId(row.id)
    try {
      await withLoaderTimeout(send, 'review:own', REVIEW_MUTATION_TIMEOUT_MS)
      notify(done, 'success')
    } catch (error) {
      // 404: somebody else decided it, or it was already sent again from another page.
      notify((error as { status?: unknown }).status === 404 ? reviewStaleDecisionText('already_decided', (key) => tr(key, '')) : localizeBranchReviewError(row, error, (key) => tr(key, '')), 'error')
    } finally {
      await reload(true)
      finishKeyedAction(actionRef, row.id)
      setBusyId(null)
    }
  }

  const submitReject = async () => {
    const draft = rejectDraft
    if (!draft) return
    const { row } = draft
    if (draft.kind === 'withdraw') {
      setRejectDraft(null)
      await answerOwn(row, () => withdrawRequest(row.id), tr('review_withdrawn', 'Withdrawn'))
      return
    }
    const back = draft.kind === 'back'
    if (!canReview) { setRejectDraft(null); notify(tr('perm_view_only_generic', 'View access: you do not have permission to make this change.'), 'error'); return }
    // Trimmed, and never longer than the field allows; blank is "no reason" for a rejection (optional, sent as null).
    // Sending back needs one: it says what to change.
    const reason = draft.reason.trim()
    if (back && !reason) return
    if (!beginKeyedAction(actionRef, row.id)) return
    setBusyId(row.id)
    try {
      await withLoaderTimeout(
        (): Promise<unknown> => back ? sendBackRequest(row.id, reason) : rejectPendingAction(row.id, reason || null),
        'review:reject',
        REVIEW_MUTATION_TIMEOUT_MS,
      )
      setRejectDraft(null)
      notify(back ? tr('review_sent_back', 'Sent back') : tr('pending_action_rejected', 'Rejected'), 'success')
      await reload(back)
    } catch (error) {
      // A reason the Worker refused leaves the request open -- keep the dialog and the typed text, and say why.
      const reasonRefusal = reviewRejectReasonRefusalText(error, (key) => tr(key, ''))
      if (reasonRefusal) {
        setRejectDraft((current) => (current && current.row.id === row.id ? { ...current, refusal: reasonRefusal } : current))
        return
      }
      setRejectDraft(null)
      const stale = reviewStaleDecision(error)
      if (stale) {
        notify(reviewStaleDecisionText(stale, (key) => tr(key, '')), 'warning')
        await reload(true)
        return
      }
      const detail = error as { code?: unknown; permission?: unknown } | null
      notify(detail?.code === 'review_asker_gone' ? tr('review_asker_gone', 'The person who asked can no longer answer. Approve or reject it.')
        : reviewApprovalRefusalText(detail?.code, row.section, (key) => tr(key, ''), detail?.permission) ?? (error instanceof Error ? error.message : String(error || '')), 'error')
    } finally {
      finishKeyedAction(actionRef, row.id)
      setBusyId(null)
    }
  }

  // A discount asked at the till: the server sends what people read of it (cloudflare/src/lib/discountApproval.ts reviewRowShown), and it is told and answered as in the pop-up.
  const discountOf = (row: PendingActionRow): WaitingDiscount | null => {
    const shown = row.section === 'pos' && row.action_type === 'discount' ? reviewPayload(row) as unknown as WaitingDiscount : null
    return shown && typeof shown.product === 'string' ? { ...shown, id: row.id, requested_by: row.requested_by_name, created_at: row.created_at } : null
  }
  const discountWords = { t: (key: string) => tr(key, ''), fmtUSD: (amount: number) => fmtUSD ? fmtUSD(amount) : String(amount) }
  const rowTitle = (row: PendingActionRow): string => reviewSummaryText(row.summary || '', tr) || `${entityFieldLabel(row.entity_type, tr)}${row.entity_id != null ? ` #${row.entity_id}` : ''}`

  const pager = messages && (pageNumber > 1 || hasMore) ? (
    <PaginationControls compact rangeAsPageSize editablePageInput={false} totalItemsKnown={false} page={pageNumber} pageSize={MESSAGES_A_PAGE} pageItems={rows.length} hasNext={hasMore && !loading} onPageChange={setPageNumber} t={t} />
  ) : null

  return (
    <div className="page-scroll flex min-w-0 flex-col p-3 sm:p-6">
      <div className="sticky top-2 z-30 mb-4 min-w-0 space-y-2 bg-gray-50 pb-2 dark:bg-gray-900">
        {messages ? <MessageChips tr={tr} scopes={scopes} selected={scope} returned={returned} onPick={(picked) => { if (picked === scope) return; setScope(picked); setPageNumber(1); setRows([]); setHasLoadedOnce(false) }} /> : <>
        <ChipRail label={tr('sections', 'Sections')}>
          <span data-rail-label="" className="shrink-0 text-xs font-semibold text-slate-500">{tr('sections', 'Sections')}:</span>
          {sectionOptions.map((section) => (
            <RailChip key={section || 'all'} selected={sectionFilter === section} onClick={() => setSectionFilter(section)}>
              {section ? tr(section, section) : tr('all', 'All')}
            </RailChip>
          ))}
        </ChipRail>
        <ChipRail label={tr('status', 'Status')}>
          <span data-rail-label="" className="shrink-0 text-xs font-semibold text-slate-500">{tr('status', 'Status')}:</span>
          {statusOptions.map((status) => (
            <RailChip key={status} selected={statusFilter === status} onClick={() => setStatusFilter(status)}>
              {tr(status, status)}
            </RailChip>
          ))}
        </ChipRail>
        </>}
      </div>

      {loadError ? (
        <div className="ui-error mb-3">
          <Sentences text={loadError} />
          <button type="button" className="ml-2 font-medium underline" onClick={() => load()}>
            {tr('try_again', 'Try again')}
          </button>
        </div>
      ) : null}

      {pager ? <TopPager>{pager}</TopPager> : null}
      {loading && !hasLoadedOnce ? (
        <div className="space-y-2">
          {Array.from({ length: 4 }).map((_, index) => (
            <div key={index} className="h-16 animate-pulse rounded-xl border border-slate-200 bg-white/80 dark:border-slate-700 dark:bg-slate-900/70" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-16 text-center text-sm text-slate-400">
          <ClipboardCheck className="h-8 w-8 text-slate-300" />
          <span>{tr('no_pending_actions', 'No pending requests here.')}</span>
        </div>
      ) : (
        <div className="space-y-2">
          {rows.map((row) => {
            const expanded = expandedId === row.id
            const isBusy = busyId === row.id
            const payload = reviewPayload(row)
            const discount = discountOf(row)
            const content = discount ? [] : buildAuditFieldDiff(null, JSON.stringify(payload), key => entityFieldLabel(key, tr), (key, value) => entityFieldValue(key, value, tr))
            const destination = reviewDestination(row)
            const canNavigate = destination && can(row.section, 'view') && getHubDestinations(destination.page, { getPermissionTier, hasPermission, can }).some(item => item.id === destination.section)
            const search = row.section === 'products' ? String(payload.barcode || payload.name || '') : row.section === 'contacts' ? String(payload.phone || payload.name || '') : undefined
            const approveRefusal = row.status === 'open' ? approveRefusalCode(row) : null
            // Somebody who may answer it reads the customer; anybody else gets the refusal of the usual buttons.
            const answersHere = discount?.outcome === 'open' && canReview && !approveRefusal && discount.customer_name !== undefined
            // One that ran out of time has ended before the next request writes it down.
            const status = discount?.outcome === 'expired' ? 'ended' : row.status
            const outcome = discount ? discountOutcomeText(discount.outcome, discount.receipt_number, discountWords) : ''
            const own = row.requested_by != null && user?.id != null && Number(row.requested_by) === Number(user.id)
            // Open with a note: the reviewer asked for something. With its time it is with the person who asked; sent again, the
            // time is cleared and their answer follows the note. Rejected by the asker themself: they withdrew it.
            const [note, answerLine] = !discount && row.status === 'open' && row.reject_reason ? row.reject_reason.split('\n↳ ') : []
            const sentBack = Boolean(note) && Boolean(row.reviewed_at)
            const withdrawn = !discount && row.status === 'rejected' && row.reviewed_by != null && Number(row.reviewed_by) === Number(row.requested_by)
            return (
              <div key={row.id} className="rounded-xl border border-slate-200 bg-white shadow-sm dark:border-slate-700 dark:bg-slate-900">
                <div className="flex flex-wrap items-start justify-between gap-2 p-3">
                  {/* A width the text keeps: on a narrow screen the buttons go under it instead of squeezing it. */}
                  <div className="min-w-0 flex-1 basis-56">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                        {tr(row.section, row.section)}
                      </span>
                      <span className="text-xs text-slate-400">{tr(row.action_type, row.action_type)} / {entityFieldLabel(row.entity_type, tr)}</span>
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${sentBack ? 'bg-orange-50 text-orange-700 dark:bg-orange-950/40 dark:text-orange-300' : statusBadgeClass(withdrawn ? 'ended' : status)}`}>
                        {sentBack ? tr('review_sent_back', 'Sent back') : withdrawn ? tr('review_withdrawn', 'Withdrawn') : tr(status, status)}
                      </span>
                    </div>
                    {discount ? <div className="mt-1"><ApprovalCard key={row.status} request={discount} canAnswer={answersHere} onAnswered={() => { void reload(true) }} /></div> : <p className="mt-1 detail-scroll-text text-sm font-medium text-slate-700 dark:text-slate-200">
                      {rowTitle(row)}
                      {canNavigate && destination ? <> · <EntityLink page={destination.page} anchor={hubAnchor(destination.page, destination.section)} search={search} navigate={navigateTo}>{tr('view_details', 'View details')}</EntityLink></> : null}
                    </p>}
                    {discount ? null : <p className="mt-0.5 text-xs text-slate-400">
                      {tr('requested_by', 'Requested by')}: {row.requested_by_name || '--'} · {formatDateTime(row.created_at)}
                    </p>}
                    {note ? (
                      <div className="mt-0.5 text-xs [overflow-wrap:anywhere]">
                        <p className="font-medium text-orange-700 dark:text-orange-300">
                          {note} — {row.reviewed_by_name || '--'}{sentBack ? ` · ${formatDateTime(row.reviewed_at)}` : ''}
                        </p>
                        {answerLine ? <p className="font-medium text-slate-700 dark:text-slate-200">{tr('review_answer', 'Answer')}: {answerLine}</p> : null}
                        {sentBack && own ? <p className="text-slate-500 dark:text-slate-400">{tr('review_amount_hint', 'To change the amount: Withdraw, then ask again.')}</p> : null}
                        {sentBack && own ? (
                          <input
                            name="review_answer"
                            value={answers[row.id] || ''}
                            onChange={(event) => setAnswers((current) => ({ ...current, [row.id]: event.target.value }))}
                            maxLength={200}
                            aria-label={tr('review_your_answer', 'Your answer')}
                            placeholder={tr('review_your_answer', 'Your answer')}
                            className="input mt-1 h-9 w-full max-w-md text-sm"
                          />
                        ) : null}
                      </div>
                    ) : (discount ? row.reviewed_by_name : row.status !== 'open' && !withdrawn) ? (
                      <p className="mt-0.5 text-xs text-slate-400">
                        {tr('reviewed_by', 'Reviewed by')}: {row.reviewed_by_name || '--'} · {formatDateTime(row.reviewed_at)}
                        {row.status === 'rejected' && row.reject_reason ? ` — ${row.reject_reason}` : ''}
                      </p>
                    ) : null}
                    {discount?.answer ? <p className="mt-0.5 text-xs font-medium text-slate-700 [overflow-wrap:anywhere] dark:text-slate-200">
                      {[tr('approval_given_at', 'Approved at {price}').replace('{price}', () => priceText(discountWords.fmtUSD, discount.answer!.price_usd)), discount.answer.note].filter(Boolean).join(' · ')}
                    </p> : null}
                    {outcome ? <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                      {discount?.outcome === 'used' && can('sales', 'view') ? <EntityLink page="sales" anchor="hub:sales:sales" {...saleLinkTarget(row.entity_id, discount.receipt_number)} navigate={navigateTo}>{outcome}</EntityLink> : outcome}
                    </p> : null}
                    {discount ? null : <div className="mt-2 min-w-0 space-y-1 [overflow-wrap:anywhere]">
                      {(expanded ? content : content.slice(0, 3)).map(field => <AuditFieldDiffLine key={field.key} row={field} />)}
                      {!content.length ? <p className="text-xs text-slate-400">{tr('historical_details_unavailable', 'Historical details unavailable')}</p> : null}
                    </div>}
                    {content.length > 3 ? <button type="button" aria-expanded={expanded} className="mt-1 text-xs font-medium text-blue-600 underline dark:text-blue-400" onClick={() => setExpandedId(expanded ? null : row.id)}>
                      {expanded ? tr('hide_details', 'Hide details') : tr('view_details', 'View details')}
                    </button> : null}
                  </div>
                  {sentBack && own ? (
                    <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1">
                      <button
                        type="button"
                        onClick={() => { void answerOwn(row, () => sendRequestAgain(row.id, (answers[row.id] || '').trim()), tr('review_sent_again', 'Sent again')) }}
                        disabled={isBusy}
                        className="inline-flex items-center gap-1 rounded-lg bg-blue-50 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50 dark:bg-blue-950/40 dark:text-blue-300"
                      >
                        <Send className="h-3.5 w-3.5" />
                        {tr('review_send_again', 'Send again')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setRejectDraft({ row, reason: '', refusal: '', kind: 'withdraw' })}
                        disabled={isBusy}
                        className="inline-flex items-center gap-1 rounded-lg bg-red-50 px-2.5 py-1 text-xs font-medium text-red-600 hover:bg-red-100 disabled:opacity-50 dark:bg-red-950/40 dark:text-red-300"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        {tr('review_withdraw', 'Withdraw')}
                      </button>
                    </div>
                  ) : row.status === 'open' && canReview && !answersHere && discount?.outcome !== 'expired' ? (
                    <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1">
                      {approveRefusal ? (
                        <span className="max-w-[16rem] text-xs text-slate-400">{refusalText(approveRefusal, row.section)}</span>
                      ) : (
                      <button
                        type="button"
                        onClick={() => handleApprove(row)}
                        disabled={isBusy}
                        aria-label={tr('approve', 'Approve')}
                        title={tr('approve', 'Approve')}
                        className="inline-flex items-center gap-1 rounded-lg bg-green-50 px-2.5 py-1 text-xs font-medium text-green-700 hover:bg-green-100 disabled:opacity-50 dark:bg-green-950/40 dark:text-green-300"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        {tr('approve', 'Approve')}
                      </button>
                      )}
                      {!discount && !sentBack && !own ? (
                        <button
                          type="button"
                          onClick={() => handleReject(row, 'back')}
                          disabled={isBusy}
                          aria-label={tr('review_send_back', 'Send back')}
                          title={tr('review_send_back', 'Send back')}
                          className="inline-flex items-center gap-1 rounded-lg bg-orange-50 px-2.5 py-1 text-xs font-medium text-orange-700 hover:bg-orange-100 disabled:opacity-50 dark:bg-orange-950/40 dark:text-orange-300"
                        >
                          <CornerUpLeft className="h-3.5 w-3.5" />
                          {tr('review_send_back', 'Send back')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => handleReject(row)}
                        disabled={isBusy}
                        aria-label={tr('reject', 'Reject')}
                        title={tr('reject', 'Reject')}
                        className="inline-flex items-center gap-1 rounded-lg bg-red-50 px-2.5 py-1 text-xs font-medium text-red-600 hover:bg-red-100 disabled:opacity-50 dark:bg-red-950/40 dark:text-red-300"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        {tr('reject', 'Reject')}
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {pager}

      {mergeDraft ? (
        <ReviewMergeDialog
          t={t}
          tr={tr}
          fmtUSD={fmtUSD}
          preview={mergeDraft.preview}
          working={busyId === mergeDraft.row.id}
          onConfirm={() => {
            const draft = mergeDraft
            setMergeDraft(null)
            void handleApprove(draft.row, draft.preview.survivorId, draft.preview.fingerprint)
          }}
          onClose={() => setMergeDraft(null)}
        />
      ) : null}

      {rejectDraft ? (
        <ConfirmDialog
          t={t}
          title={rejectDraft.kind === 'back' ? tr('review_send_back', 'Send back') : rejectDraft.kind === 'withdraw' ? tr('review_withdraw', 'Withdraw') : tr('reject', 'Reject')}
          message={rowTitle(rejectDraft.row)}
          items={[{ label: tr('status', 'Status'), value: rejectDraft.kind === 'back' ? `${tr('open', 'Open')} \u2192 ${tr('review_sent_back', 'Sent back')}`
            : rejectDraft.kind === 'withdraw' ? `${tr('review_sent_back', 'Sent back')} \u2192 ${tr('review_withdrawn', 'Withdrawn')}` : `${tr('open', 'Open')} \u2192 ${tr('rejected', 'Rejected')}` }]}
          confirmLabel={rejectDraft.kind === 'back' ? tr('review_send_back', 'Send back') : rejectDraft.kind === 'withdraw' ? tr('review_withdraw', 'Withdraw') : tr('reject', 'Reject')}
          danger={rejectDraft.kind !== 'back'}
          confirmDisabled={rejectDraft.kind === 'back' && !rejectDraft.reason.trim()}
          working={busyId === rejectDraft.row.id}
          onConfirm={() => { void submitReject() }}
          onClose={() => setRejectDraft(null)}
        >
          {rejectDraft.kind === 'withdraw' ? null : <div>
            <label htmlFor="review-reject-reason" className="mb-1 block text-xs font-medium leading-relaxed text-gray-600 dark:text-gray-300">
              {rejectDraft.kind === 'back' ? tr('review_send_back_prompt', 'What should change?') : tr('reject_reason_prompt', 'Reason for rejecting:')}
            </label>
            <textarea
              id="review-reject-reason"
              name="review_reject_reason"
              className="input resize-none leading-relaxed"
              rows={2}
              autoFocus
              maxLength={REVIEW_REASON_MAX_LENGTH}
              value={rejectDraft.reason}
              disabled={busyId === rejectDraft.row.id}
              aria-describedby="review-reject-reason-count"
              onChange={(event) => {
                const reason = event.target.value.slice(0, REVIEW_REASON_MAX_LENGTH)
                setRejectDraft((current) => (current ? { ...current, reason, refusal: '' } : current))
              }}
            />
            <div className="mt-1 flex items-start gap-2">
              {rejectDraft.refusal ? (
                <p role="alert" className="ui-error-field min-w-0 flex-1 leading-relaxed"><Sentences text={rejectDraft.refusal} /></p>
              ) : null}
              <span
                id="review-reject-reason-count"
                className={`ml-auto shrink-0 text-xs leading-relaxed tabular-nums ${rejectDraft.reason.length >= REVIEW_REASON_MAX_LENGTH ? 'font-medium text-amber-600 dark:text-amber-400' : 'text-gray-400'}`}
              >
                {`${rejectDraft.reason.length}/${REVIEW_REASON_MAX_LENGTH}`}
              </span>
            </div>
          </div>}
        </ConfirmDialog>
      ) : null}
    </div>
  )
}
