import { useCallback, useEffect, useRef, useState } from 'react'
import { approveInventoryCheckCount, approveInventoryCheckTask, closeInventoryCheckTask, issueInventoryCheckTask, pickupInventoryCheckTask, readInventoryCheckTasks, recountInventoryCheckCount, recountInventoryCheckTask, releaseInventoryCheckTask, type InventoryCheckListScope, type InventoryCheckTask, type InventoryCheckTaskScope, type InventoryCheckTasksAnswer, type InventoryCheckWriteScope } from '../../api/inventoryChecksTransport.ts'
import { createClientRequestId } from '../../api/requestIds.ts'
import { startVisibleInterval } from '../../utils/visibilityPolling.ts'
import type { ConfirmRequest } from '../shared/useConfirmDialog.tsx'
import { taskRefusalSentence, type TaskReview } from './inventoryCheckTaskText.ts'
import { unknownSaveFallback } from './inventoryCheckSaveText.ts'
import { isSwitchOff404 } from './inventoryWired.ts'

/** How often an open board asks again (the answer is cached per branch and page on the Worker; the screen redraws only when the version moved). */
export const TASKS_REFRESH_MS = 30_000

// The last board answer per authority boundary and branch: a later open draws it at once and reads again in the background (changed rows update in place).
const held = new Map<string, InventoryCheckTasksAnswer>()
// The boundary under which the list switch answered 404 (ic_wired off): the tab then shows no Tasks until the authority changes.
let offBoundary: string | null = null
/** Test seam: forget everything this tab held. */
export function resetInventoryCheckTasksMemory() { held.clear(); offBoundary = null }
/** Whether this tab learned that Tasks do not exist (the list switch is off) under this authority. */
export const inventoryCheckTasksOff = (boundary: string) => offBoundary === boundary

export type TaskOutcome<T = unknown> =
  | { kind: 'done'; result: T | null; alreadyMine?: boolean }
  | { kind: 'cancelled' }
  | { kind: 'busy' }
  | { kind: 'refused'; message: string; tone: 'warning' | 'error'; code: string | null }
  | { kind: 'unknown'; message: string }

async function refusalSentence(cause: unknown): Promise<{ key: string; fallback: string } | undefined> {
  const code = (cause as { code?: unknown } | null)?.code
  if (typeof code !== 'string') return undefined
  const { REFUSAL_MESSAGES } = await import('./inventoryCheckRefusals.ts')
  return Object.hasOwn(REFUSAL_MESSAGES, code) ? REFUSAL_MESSAGES[code] : undefined
}

type Args = {
  boundary: string
  branchId: string
  /** The board (or a task view) is on screen: it is read now, and again when the app returns to the foreground. Nothing else reads it, and nothing polls. */
  enabled: boolean
  /** The date range and "Mine" chosen on the list. */
  scope?: InventoryCheckListScope
  /** The closed page the board was on when it was left. */
  firstClosedPage?: number
  /** The task a task view shows: a hand back (mine true, then false) is noticed on the board read. */
  taskId: string
  writeScope: InventoryCheckWriteScope
  current: () => boolean
  t: (key: string) => string | null | undefined
  tr: (key: string, fallback: string) => string
  askToConfirm: (request: ConfirmRequest) => Promise<boolean>
  unknownSaveKey: (cause: unknown) => string
  /** False while the device is offline: every write is refused with the page's offline sentence, as every other save on the page is. */
  canWriteToServer: boolean
}
type Attempt = { requestId: string; scope?: InventoryCheckTaskScope; revision?: number | null; reason?: string }

export function useInventoryCheckTasks(args: Args) {
  const { boundary, branchId, enabled } = args
  const scope = args.scope ?? {}, scopeKey = `${scope.startDate ?? ''}|${scope.endDate ?? ''}|${scope.mine ?? ''}`
  // Another branch or another filter starts again at the first closed page.
  const listed = `${branchId}|${scopeKey}`
  const [closedPageState, setClosedPageState] = useState({ listed, page: args.firstClosedPage ?? 1 })
  const closedPage = closedPageState.listed === listed ? closedPageState.page : 1
  const setClosedPage = useCallback((page: number) => setClosedPageState({ listed, page: Math.max(1, page) }), [listed])
  const key = `${boundary}:${listed}:${closedPage}`
  for (const existing of [...held.keys()]) if (!existing.startsWith(`${boundary}:`)) held.delete(existing)
  const [board, setBoard] = useState<InventoryCheckTasksAnswer | null>(() => held.get(key) ?? null)
  const [loading, setLoading] = useState(!held.has(key))
  const [failed, setFailed] = useState(false)
  /** A read of this screen has answered (with rows or a failure): until then the board on screen may be the held one. */
  const [answered, setAnswered] = useState(false)
  const [off, setOff] = useState(offBoundary === boundary)
  /** The sentence of a 403 the board answered (this account may not work tasks): the held rows are gone and this is shown instead. */
  const [refusal, setRefusal] = useState('')
  const [handedBack, setHandedBack] = useState(false)
  const [busy, setBusy] = useState(false)
  const [retrying, setRetrying] = useState<string | null>(null)
  const latest = useRef(board)
  latest.current = board
  const inFlight = useRef(false)
  const attempts = useRef(new Map<string, Attempt>())
  const abort = useRef<AbortController | null>(null)
  const live = useRef(true)
  const argsRef = useRef(args)
  argsRef.current = args
  const drawnKey = useRef(key)
  // The branch choice and filters the rows on screen were read for.
  const drawnFor = useRef(`${boundary}:${listed}`)
  useEffect(() => { live.current = true; return () => { live.current = false; abort.current?.abort() } }, [])

  const refresh = useCallback(async () => {
    if (!branchId || offBoundary === boundary) return
    abort.current?.abort()
    const controller = new AbortController()
    abort.current = controller
    try {
      const answer = await readInventoryCheckTasks(branchId, controller.signal, closedPage, argsRef.current.scope)
      if (controller.signal.aborted || !live.current || !argsRef.current.current()) return
      const watched = argsRef.current.taskId
      const before = watched ? latest.current?.items.find(item => item.id === watched) : undefined
      const after = watched ? answer.items.find(item => item.id === watched) : undefined
      if (before?.mine === true && after && after.mine === false && after.status === 'open') setHandedBack(true)
      else if (after?.mine === true) setHandedBack(false)
      // The same board version: nothing changed, so the rows already on screen are kept as they are (no redraw).
      const unchanged = drawnKey.current === key && latest.current?.version === answer.version && latest.current.closed?.page === answer.closed?.page
      if (!unchanged) { held.set(key, answer); drawnKey.current = key; drawnFor.current = `${boundary}:${listed}`; latest.current = answer; setBoard(answer) }
      setFailed(false); setRefusal(''); setLoading(false); setAnswered(true)
    } catch (cause) {
      if (controller.signal.aborted || !live.current || !argsRef.current.current()) return
      const refused = (cause as { status?: unknown; code?: unknown } | null)
      if (isSwitchOff404(cause)) { offBoundary = boundary; setOff(true) }
      else if (refused?.status === 403 && refused.code === 'inventory_check_tasks_required') {
        // This account may not work tasks: rows held from an earlier answer (and their buttons) go, and the refusal's own sentence is shown.
        held.delete(key); latest.current = null; setBoard(null); setFailed(false)
        const mapped = await refusalSentence(cause)
        if (controller.signal.aborted || !live.current || !argsRef.current.current()) return
        setRefusal(argsRef.current.tr(mapped?.key ?? 'inventory_check_error_tasks_required', mapped?.fallback ?? 'You do not have permission to pick up or count tasks.'))
      } else setFailed(true)
      setLoading(false); setAnswered(true)
    }
  }, [key, branchId, boundary, closedPage])

  useEffect(() => { if (enabled) void refresh() }, [enabled, refresh])
  useEffect(() => {
    if (!enabled) return
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh() }
    document.addEventListener('visibilitychange', onVisible)
    // The board follows the others' work while it is open: one read per interval, only while the page is visible; an unchanged version redraws nothing.
    const stopTimer = startVisibleInterval(() => { void refresh() }, TASKS_REFRESH_MS, { refreshOnVisible: false })
    return () => { document.removeEventListener('visibilitychange', onVisible); stopTimer() }
  }, [enabled, refresh])

  // One write at a time. The first send asks the shared review; a repeat after an unknown outcome reuses the frozen request id and asks nothing.
  async function perform<T>(attemptKey: string, review: TaskReview | null, scopeKind: 'ids' | 'filters' | undefined, send: (attempt: Attempt) => Promise<T>, freeze?: () => Partial<Attempt>): Promise<TaskOutcome<T>> {
    if (inFlight.current) return { kind: 'busy' }
    if (!args.canWriteToServer) return { kind: 'refused', code: 'offline', tone: 'error', message: args.tr('inventory_check_count_blocked_offline', 'Saving is unavailable while offline.') }
    let attempt = attempts.current.get(attemptKey)
    if (!attempt) {
      if (review) {
        inFlight.current = true
        const confirmed = await args.askToConfirm(review).finally(() => { inFlight.current = false })
        if (!confirmed || !live.current || !args.current()) return { kind: 'cancelled' }
      }
      attempt = { requestId: createClientRequestId('inventory_check'), ...(freeze ? freeze() : {}) }
      attempts.current.set(attemptKey, attempt)
    }
    inFlight.current = true; setBusy(true); setRetrying(null)
    try {
      const result = await send(attempt)
      attempts.current.delete(attemptKey)
      return { kind: 'done', result }
    } catch (cause) {
      if ((cause as { outcome?: string } | null)?.outcome === 'unknown') {
        setRetrying(attemptKey)
        return { kind: 'unknown', message: ((key: string) => args.tr(key, unknownSaveFallback(key)))(args.unknownSaveKey(cause)) }
      }
      attempts.current.delete(attemptKey)
      const code = typeof (cause as { code?: unknown } | null)?.code === 'string' ? (cause as { code: string }).code : null
      const figures = taskRefusalSentence(args.t, cause, scopeKind)
      const mapped = figures ? null : await refusalSentence(cause)
      // A pickup that someone else holds is a notice (their name), not an error.
      const named = code === 'inventory_check_task_picked_up' && figures !== null
      const mine = code === 'inventory_check_task_picked_up' && (cause as { mine?: unknown }).mine === true
      return { kind: 'refused', code: mine ? 'mine' : code, tone: named ? 'warning' : 'error', message: figures ?? (mapped ? args.tr(mapped.key, mapped.fallback) : args.tr('inventory_check_save_failed', 'Check not saved. Try again.')) }
    } finally { inFlight.current = false; if (live.current) setBusy(false) }
  }

  /** Issue a task. `scope` is frozen with the request id, so a retry after an unknown outcome sends exactly the same thing. */
  function issue(branch: number, scope: InventoryCheckTaskScope, review: TaskReview) {
    return perform('issue', review, 'productIds' in scope ? 'ids' : 'filters', attempt => issueInventoryCheckTask(args.writeScope, { branchId: branch, requestId: attempt.requestId, scope: attempt.scope ?? scope }), () => ({ scope }))
  }
  async function pickup(task: InventoryCheckTask, review: TaskReview, options: { leaving?: boolean } = {}): Promise<TaskOutcome> {
    const outcome = await perform(`pickup:${task.id}`, review, undefined, attempt => pickupInventoryCheckTask(args.writeScope, task.id, attempt.requestId))
    // A task I already hold is the success this asked for.
    // A view that is about to open reads the board itself, so it is not read twice.
    if (outcome.kind === 'refused' && outcome.code === 'mine') { if (!options.leaving) void refresh(); return { kind: 'done', result: null, alreadyMine: true } }
    if (outcome.kind === 'done') setHandedBack(false)
    // A success that leaves for the task view reads nothing here: the view reads the board itself when it opens.
    if ((outcome.kind === 'done' && !options.leaving) || (outcome.kind === 'refused' && outcome.code !== 'offline')) void refresh()
    return outcome
  }
  async function release(task: InventoryCheckTask, review: TaskReview, options: { leaving?: boolean } = {}): Promise<TaskOutcome> {
    const outcome = await perform(`release:${task.id}`, review, undefined, attempt => releaseInventoryCheckTask(args.writeScope, task.id, attempt.requestId))
    if ((outcome.kind === 'done' && !options.leaving) || (outcome.kind === 'refused' && outcome.code !== 'offline')) void refresh()
    return outcome
  }
  /** Hand a sent count back for a recount. `ask` answers why (null goes back); a retry after an unknown outcome sends the same words under the same request id. */
  const recount = (task: InventoryCheckTask, ask: () => Promise<string | null>) => handBack(`recount:${task.id}`, ask, (id, reason) => recountInventoryCheckTask(args.writeScope, task.id, id, reason))
  /** The same for a count made without a task. */
  const recountCount = (sessionId: string, ask: () => Promise<string | null>) => handBack(`recount-count:${sessionId}`, ask, (id, reason) => recountInventoryCheckCount(args.writeScope, sessionId, id, reason))
  async function handBack(attemptKey: string, ask: () => Promise<string | null>, send: (requestId: string, reason: string) => Promise<unknown>): Promise<TaskOutcome> {
    let reason = attempts.current.get(attemptKey)?.reason
    if (reason === undefined) {
      const answer = await ask()
      if (answer === null || !live.current || !args.current()) return { kind: 'cancelled' }
      reason = answer
    }
    const outcome = await perform(attemptKey, null, undefined, attempt => send(attempt.requestId, attempt.reason!), () => ({ reason }))
    if (outcome.kind === 'done' || (outcome.kind === 'refused' && outcome.code !== 'offline')) void refresh()
    return outcome
  }
  async function close(task: InventoryCheckTask, review: TaskReview): Promise<TaskOutcome> {
    const outcome = await perform(`close:${task.id}`, review, undefined, attempt => closeInventoryCheckTask(args.writeScope, task.id, task.revision, attempt.requestId))
    if (outcome.kind === 'done' || (outcome.kind === 'refused' && outcome.code !== 'offline')) void refresh()
    return outcome
  }
  /** Approve a submitted count that waits: the same one-write review, no board read (a count is not on the board). */
  function approveCount(sessionId: string, review: TaskReview, expectedRevision?: number | null): Promise<TaskOutcome> {
    // The revision the person saw travels with the request: sent again after a lost answer, a count changed meanwhile is refused.
    return perform(`approve-count:${sessionId}`, review, undefined, attempt => approveInventoryCheckCount(args.writeScope, sessionId, attempt.requestId, attempt.revision), () => ({ revision: expectedRevision }))
  }
  async function approve(task: InventoryCheckTask, review: TaskReview, seenAt?: string | null): Promise<TaskOutcome> {
    const outcome = await perform(`approve:${task.id}`, review, undefined, attempt => approveInventoryCheckTask(args.writeScope, task.id, attempt.requestId, seenAt))
    if (outcome.kind === 'done' || (outcome.kind === 'refused' && outcome.code !== 'offline')) void refresh()
    return outcome
  }
  return { closedPage, setClosedPage, board: drawnFor.current === `${boundary}:${listed}` ? board : held.get(key) ?? null, loading, failed, answered, refusal, off, handedBack, busy, retrying, refresh, issue, pickup, release, recount, recountCount, close, approve, approveCount }
}
