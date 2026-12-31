import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  beginTrackedRequest,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from './loaders'
import { resolveReplayAction } from './actionReplay'
import { scopedWorkDraftKey } from './workDrafts.ts'
import { effectivePermissions } from './permissions.ts'
import { actorReadStorageKey, captureActorReadScope, assertActorReadScope, isActorReadScopeCurrent, type ActorReadScope } from '../api/actorReadScope.ts'

type ActionDirection = 'undo' | 'redo'
type ActionHistoryId = string | number
type HistoryAction = () => unknown | Promise<unknown>
type NotifyFn = (message: string, type?: string) => void

type ActionHistoryUser = {
  id?: unknown
  name?: unknown
  username?: unknown
  role_code?: unknown
  role_permissions?: unknown
  permissions?: unknown
}

type ActionHistoryInput = {
  id?: unknown
  label?: unknown
  undo?: HistoryAction
  redo?: HistoryAction
  // Optional refresh-only callback (K1). When the server replays the reversal
  // itself (undo_payload/redo_payload names a registered applier and the
  // /undo|/redo response is applied:true), the closure must NOT also mutate --
  // that would be a redundant, and under optimistic-concurrency a conflicting,
  // second write. If `refresh` is provided it is called INSTEAD of the closure
  // to re-pull the page's data; without it, the closure runs as before.
  refresh?: HistoryAction
  // F2 (5 Oct 2026): the undo (or redo) closure only EXPLAINS why this action
  // cannot be reversed here (it moved stock, which is reversed from its own
  // ledger record) and where to go instead. Such a refusal never transitions
  // the server row, never marks it failed and never moves between stacks.
  undoRefused?: boolean
  redoRefused?: boolean
  serverId?: unknown
  server_id?: unknown
  scope?: unknown
  entity?: unknown
  entity_id?: unknown
  entityId?: unknown
  undoLabel?: unknown
  redoLabel?: unknown
  undo_payload?: unknown
  redo_payload?: unknown
}

type ActionHistoryEntry = {
  id: string
  label: string
  undo?: HistoryAction
  redo?: HistoryAction
  refresh?: HistoryAction
  undoRefused: boolean
  redoRefused: boolean
  serverId: ActionHistoryId | null
  scope: string
  entity: unknown | null
  entity_id: unknown | null
}

type ServerHistoryItem = {
  id?: string | number
  label?: string
  status?: string
  [key: string]: unknown
}

export function buildServerReplayRequest(payload: Record<string, unknown> | undefined) {
  const applier = String(payload?.applier || '')
  const generationGuarded = applier.endsWith('.bulk')
    || (applier === 'product.merge' && payload?.merge_version === 3)
    || applier === 'sale.settlement'
    || applier === 'sale.customer.single'
    || applier === 'sale.delivery.single'
    || applier === 'product.merge.group'
    || applier === 'product.remove'
    || applier === 'stock.transfer'
    || applier === 'stock.session'
    || applier === 'stock.quantity_set'
    || applier === 'stock.session_line_edit'
    || applier === 'customer.gender_restore'
  return {
    require_applied: true,
    ...(generationGuarded && payload?.generation != null ? { expected_generation: payload.generation } : {}),
  }
}

// 409 undo_history_stale (cloudflare/src/lib/undoAppliers.ts UNDO_HISTORY_STALE_CODE): the server's row is not in the
// state this tab expected -- another session's Undo or Redo already moved it, or its generation moved on. The row
// then holds THAT session's result, so nothing here may write a status over it.
export const UNDO_HISTORY_STALE_CODE = 'undo_history_stale'

export type PendingGroupRedo = { version: 1; history_id: number; group_operation_id: string; expected_generation: number }

export function pendingGroupRedo(value: unknown, historyId: unknown): PendingGroupRedo | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const receipt = value as PendingGroupRedo
  if (Object.keys(receipt).sort().join(',') !== 'expected_generation,group_operation_id,history_id,version' || receipt.version !== 1
    || !Number.isSafeInteger(receipt.history_id) || receipt.history_id <= 0 || String(receipt.history_id) !== String(historyId)
    || !Number.isSafeInteger(receipt.expected_generation) || receipt.expected_generation < 0
    || !/^product-merge-group-[a-f0-9]{64}$/.test(receipt.group_operation_id)) return null
  return receipt
}

function committedGroupRedo(error: unknown, historyId: unknown): PendingGroupRedo | null {
  const refusal = error as { status?: unknown; code?: unknown; params?: Record<string, unknown> } | null
  if (Number(refusal?.status) !== 409 || refusal?.code !== 'merge_group_redo_committed' || refusal.params?.committed !== true) return null
  return pendingGroupRedo({ version: 1, history_id: refusal.params.history_id, group_operation_id: refusal.params.group_operation_id,
    expected_generation: refusal.params.expected_generation }, historyId)
}

function isCommittedGroupRedo(error: unknown): boolean {
  const refusal = error as { status?: unknown; code?: unknown } | null
  return Number(refusal?.status) === 409 && refusal?.code === 'merge_group_redo_committed'
}

export function isStaleHistoryRefusal(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const refusal = error as { status?: unknown; code?: unknown }
  return Number(refusal.status) === 409 && refusal.code === UNDO_HISTORY_STALE_CODE
}

export type PendingTransferReplay = { serverId: ActionHistoryId; direction: ActionDirection; operationId: string; generation: number }

/** Persist the exact transition before I/O. A lost response must never adopt a newer generation. */
export async function executeTransferReplay(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  key: string,
  requested: PendingTransferReplay,
  send: (pending: PendingTransferReplay, body: { require_applied: true; expected_generation: number }) => Promise<unknown>,
): Promise<unknown> {
  const raw = storage.getItem(key)
  const pending = raw ? JSON.parse(raw) as PendingTransferReplay : requested
  if (String(pending.serverId) !== String(requested.serverId) || pending.operationId !== requested.operationId) {
    throw new Error('Resolve the pending transfer history action first.')
  }
  if (!pending.operationId || !Number.isInteger(pending.generation) || pending.generation < 0
    || !['undo', 'redo'].includes(pending.direction)) throw new Error('Transfer history provenance is unavailable.')
  const serialized = JSON.stringify(pending)
  storage.setItem(key, serialized)
  if (storage.getItem(key) !== serialized) throw new Error('The history retry could not be saved. No request was sent.')
  let response: unknown
  try { response = await send(pending, { require_applied: true, expected_generation: pending.generation }) }
  catch (error) {
    const refusal = error as { status?: number; transientGateway?: boolean; code?: string }
    // These application refusals are authoritative no-ops. Transport/edge/5xx
    // failures remain uncertain and must retain the exact request identity.
    if ((refusal.status === 409 || refusal.status === 403) && !refusal.transientGateway && refusal.code !== 'edge_interference') storage.removeItem(key)
    throw error
  }
  if (!(response && typeof response === 'object' && (response as { applied?: unknown }).applied === true)) {
    throw new Error('Transfer history was not applied.')
  }
  storage.removeItem(key)
  return response
}

type UserOption = {
  id: string | number
  name?: string
  username?: string
}

type ActionHistoryTransportModule = typeof import('../api/actionHistoryTransport.ts')

type ActionHistoryOptions = {
  limit?: number
  notify?: NotifyFn
  scope?: string
  enabled?: boolean
  user?: ActionHistoryUser | null
}

declare global {
  interface Window {
    api?: Record<string, any>
  }
}

const ACTION_HISTORY_LOAD_TIMEOUT_MS = 10000
const ACTION_HISTORY_USERS_TIMEOUT_MS = 8000
let actionHistoryTransportPromise: Promise<ActionHistoryTransportModule> | null = null

function loadActionHistoryTransport(): Promise<ActionHistoryTransportModule> {
  if (!actionHistoryTransportPromise) actionHistoryTransportPromise = import('../api/actionHistoryTransport.ts')
  return actionHistoryTransportPromise
}

function normalizeActionHistoryId(value: unknown): ActionHistoryId | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const text = String(value || '').trim()
  return text || null
}

function normalizeEntry(entry: ActionHistoryInput = {}, index = 0): ActionHistoryEntry {
  return {
    id: String(entry.id || `${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`),
    label: String(entry.label || 'Recent action'),
    undo: entry.undo,
    redo: entry.redo,
    refresh: entry.refresh,
    undoRefused: entry.undoRefused === true,
    redoRefused: entry.redoRefused === true,
    serverId: normalizeActionHistoryId(entry.serverId || entry.server_id),
    scope: String(entry.scope || 'global'),
    entity: entry.entity || null,
    entity_id: entry.entity_id || entry.entityId || null,
  }
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : String(error || fallback)
}

// Root cause of "history clears on page refresh": the *undoable* stack
// (undoStack/redoStack) holds live JS closures captured from the page's
// in-memory state -- those can never survive a reload no matter what's
// cached, since there's no generic way to serialize "how to undo this"
// for arbitrary actions. That part is an inherent limit of this pattern,
// not a bug (formatServerStatus already labels those "No longer
// reversible" after a reload, correctly).
//
// What *is* fixable, and was the actual visible symptom: `serverItems`
// (the read-only recorded-actions list) only exists in React state, which
// starts empty on every mount, and `refreshServerItems` doesn't resolve
// until a network round-trip after the history is first opened -- so the
// panel showed "No recent actions" for a moment even though the server has
// the real list the whole time. Caching the last-seen list per scope in
// sessionStorage and hydrating synchronously on mount closes that gap; the
// read still runs and overwrites the cache with the authoritative data.
const ACTION_HISTORY_CACHE_PREFIX = 'actionHistory:cache:'

function cacheKeyFor(scope: string, authority: ActorReadScope): string {
  return actorReadStorageKey(`${ACTION_HISTORY_CACHE_PREFIX}${scope}`, authority)
}

export function readCachedServerItems(scope: string, authority: ActorReadScope): ServerHistoryItem[] {
  if (!isActorReadScopeCurrent(authority)) return []
  if (typeof window === 'undefined' || !window.sessionStorage) return []
  try {
    const raw = window.sessionStorage.getItem(cacheKeyFor(scope, authority))
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Number.isFinite(parsed?.at) && Date.now() - parsed.at >= 0 && Date.now() - parsed.at < 60_000 && Array.isArray(parsed.items) ? parsed.items : []
  } catch {
    return []
  }
}

export function writeCachedServerItems(scope: string, items: ServerHistoryItem[], authority: ActorReadScope): void {
  if (!isActorReadScopeCurrent(authority)) return
  if (typeof window === 'undefined' || !window.sessionStorage) return
  try {
    window.sessionStorage.setItem(cacheKeyFor(scope, authority), JSON.stringify({ at: Date.now(), items: items.slice(0, 20) }))
  } catch {
    // Storage full/unavailable (private browsing, etc.) -- the bar still
    // works, it just goes back to a brief loading gap on refresh.
  }
}

// The page behind a history list, as the change messages name it.
const PAGE_CHANNEL: Readonly<Record<string, string>> = { 'product-brands': 'products', 'product-categories': 'categories', 'product-units': 'units' }
const PUSH_WAIT_MS = 1200

/** The server tells every open page what an Undo changed. This page asks for itself when that message does not come: a tablet's line is often down. */
function refreshPageUnlessTold(scope: string): void {
  const channel = PAGE_CHANNEL[scope] || scope
  let told = false
  const listen = (event: Event) => { if ((event as CustomEvent<{ channel?: string } | null>).detail?.channel === channel) told = true }
  window.addEventListener('sync:update', listen)
  window.setTimeout(() => {
    window.removeEventListener('sync:update', listen)
    if (!told) window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel, ts: Date.now() } }))
  }, PUSH_WAIT_MS)
}

export function useActionHistory({ limit = 10, notify, scope = 'global', enabled = true, user = null }: ActionHistoryOptions = {}) {
  const readScope = captureActorReadScope('actionHistory')
  const ownerKey = `${scopedWorkDraftKey(`history_${scope}`)}:${JSON.stringify(effectivePermissions(user))}`
  const actorScope = actorReadStorageKey(`${ownerKey}:${enabled}`, readScope)
  // Whose Undo it is. The read scope also moves with every write, the entry's own record and the Undo itself included: tied to it, the list was
  // emptied the moment it was filled, and an Undo stopped after the server's half.
  const owner = `${ownerKey}:${readScope.authority}`
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const actorScopeRef = useRef(actorScope)
  actorScopeRef.current = actorScope
  const [undoStack, setUndoStack] = useState<ActionHistoryEntry[]>([])
  const [redoStack, setRedoStack] = useState<ActionHistoryEntry[]>([])
  const [serverItems, setServerItems] = useState<ServerHistoryItem[]>(() => enabled ? readCachedServerItems(actorScope, readScope) : [])
  const cachedScopeRef = useRef(actorScope)
  const cachedOwnerRef = useRef(owner)
  const [busy, setBusy] = useState<ActionDirection | ''>('')
  const [userFilter, setUserFilter] = useState('all')
  const [userOptions, setUserOptions] = useState<UserOption[]>([])
  const historyRequestRef = useRef(0)
  const usersRequestRef = useRef(0)
  const usersOwnerRef = useRef('')
  const isAdmin = useMemo(() => effectivePermissions(user).isAdmin, [user])
  // G39 item 7: nothing on a page shows the recorded list until the History
  // control is hovered, focused or opened, so the two reads
  // (/api/action-history, and /users for an admin) wait for that instead of
  // running 2.5 s after every page activation.
  const [serverItemsRequested, setServerItemsRequested] = useState(false)
  const requestServerItems = useCallback(() => { setServerItemsRequested(true) }, [])

  const refreshServerItems = useCallback((): Promise<void> => {
    if (!enabled || !serverItemsRequested || actorScopeRef.current !== actorScope || !isActorReadScopeCurrent(readScope)) return Promise.resolve()
    const requestScope = actorScope
    const authority = readScope
    const requestId = beginTrackedRequest(historyRequestRef)
    return withLoaderTimeout(
      async () => {
        const api = await loadActionHistoryTransport()
        assertActorReadScope(authority)
        return api.getActionHistory(scope, Math.max(3, limit), {
          all: isAdmin ? 1 : undefined,
          userId: isAdmin && userFilter !== 'all' ? userFilter : undefined,
        })
      },
      'Action history',
      ACTION_HISTORY_LOAD_TIMEOUT_MS,
    )
      .then((result) => {
        if (!isActorReadScopeCurrent(authority) || !isTrackedRequestCurrent(historyRequestRef, requestId) || actorScopeRef.current !== requestScope) return
        const record = result as { items?: ServerHistoryItem[] } | null
        const items = Array.isArray(record?.items) ? record.items : []
        setServerItems(items)
        // Only cache the unfiltered, default view -- an admin's per-user
        // filter result isn't what the next mount (or a different user)
        // should see flashed in before the real fetch resolves.
        if (!isAdmin || userFilter === 'all') writeCachedServerItems(actorScope, items, authority)
      })
      .catch((error: unknown) => {
        if (!isActorReadScopeCurrent(authority) || !isTrackedRequestCurrent(historyRequestRef, requestId) || actorScopeRef.current !== requestScope) return
        if ([401, 403].includes(Number((error as { status?: unknown })?.status))) {
          setServerItems([])
          writeCachedServerItems(actorScope, [], authority)
        }
      })
  }, [actorScope, enabled, isAdmin, limit, scope, serverItemsRequested, userFilter])

  // Re-hydrate from the new scope's cache immediately when `scope` changes
  // -- the useState initializer above only runs on first mount, so without
  // this a scope change would otherwise show a stale previous-scope list
  // (or an empty one) until the network fetch below catches up.
  useEffect(() => {
    if (cachedScopeRef.current === actorScope) return
    cachedScopeRef.current = actorScope
    if (cachedOwnerRef.current === owner) {
      if (enabled) setServerItems((current) => current.length ? current : readCachedServerItems(actorScope, readScope))
      return
    }
    cachedOwnerRef.current = owner
    setUndoStack([])
    setRedoStack([])
    setBusy('')
    setServerItems(enabled ? readCachedServerItems(actorScope, readScope) : [])
    setUserOptions([])
    setUserFilter('all')
    setServerItemsRequested(false)
  }, [actorScope, owner, scope])

  useEffect(() => {
    if (!enabled || !serverItemsRequested) return
    void refreshServerItems()
  }, [enabled, refreshServerItems, serverItemsRequested])

  useEffect(() => {
    if (!enabled || !serverItemsRequested) return
    if (!isAdmin || usersOwnerRef.current === owner) return
    const authority = readScope
    if (actorScopeRef.current !== actorScope || !isActorReadScopeCurrent(authority)) return
    const requestId = beginTrackedRequest(usersRequestRef)
    withLoaderTimeout(
      async () => {
        const api = await loadActionHistoryTransport()
        assertActorReadScope(authority)
        return api.getActionHistoryUsers()
      },
      'Action history users',
      ACTION_HISTORY_USERS_TIMEOUT_MS,
    )
      .then((rows) => {
        if (actorScopeRef.current !== actorScope || !isActorReadScopeCurrent(authority) || !isTrackedRequestCurrent(usersRequestRef, requestId)) return
        usersOwnerRef.current = owner
        setUserOptions(Array.isArray(rows) ? rows : [])
      })
      .catch((error: unknown) => {
        if (isActorReadScopeCurrent(authority) && isTrackedRequestCurrent(usersRequestRef, requestId) && [401, 403].includes(Number((error as { status?: unknown })?.status))) setUserOptions([])
      })
    return () => {
      invalidateTrackedRequest(usersRequestRef)
    }
  }, [actorScope, enabled, isAdmin, owner, serverItemsRequested])

  useEffect(() => () => {
    invalidateTrackedRequest(historyRequestRef)
    invalidateTrackedRequest(usersRequestRef)
  }, [])

  const pushAction = useCallback((entry: ActionHistoryInput) => {
    const nextEntry = normalizeEntry(entry)
    const reversible = typeof nextEntry.undo === 'function' && typeof nextEntry.redo === 'function'
    if (reversible) {
      setUndoStack((current) => [...current.slice(-(Math.max(1, limit) - 1)), nextEntry])
      setRedoStack([])
    }
    loadActionHistoryTransport().then((api) => api.createActionHistory({
        scope: entry.scope || scope,
        entity: entry.entity || null,
        entity_id: entry.entity_id || entry.entityId || null,
        label: nextEntry.label,
        undo_label: entry.undoLabel || `Undo ${nextEntry.label}`,
        redo_label: entry.redoLabel || `Redo ${nextEntry.label}`,
        reversible,
        undo_payload: entry.undo_payload || {},
        redo_payload: entry.redo_payload || {},
      })).then((result) => {
        const record = result as { id?: ActionHistoryId } | null
        refreshServerItems()
        if (!record?.id) return
        setUndoStack((current) => current.map((item) => item.id === nextEntry.id ? { ...item, serverId: record.id || null } : item))
      }).catch(() => {})
    return nextEntry
  }, [limit, refreshServerItems, scope])

  const runEntry = useCallback(async (direction: ActionDirection, entryId: string | number | null = null): Promise<boolean> => {
    const requestOwner = owner
    if (ownerRef.current !== requestOwner || !isActorReadScopeCurrent(readScope, false)) return false
    const source = direction === 'undo' ? undoStack : redoStack
    const entry = entryId ? source.find((item) => String(item.id) === String(entryId)) : source[source.length - 1]
    if (!entry || busy) return false
    const action = direction === 'undo' ? entry.undo : entry.redo
    if (typeof action !== 'function') return false
    if ((direction === 'undo' && entry.undoRefused) || (direction === 'redo' && entry.redoRefused)) {
      setBusy(direction)
      try {
        await Promise.resolve(action())
      } catch (error) {
        notify?.(getErrorMessage(error, `Unable to ${direction} that action right now.`), 'error')
      } finally {
        setBusy('')
      }
      return false
    }
    setBusy(direction)
    let serverTransitioned = false
    let serverApplied = false
    try {
      if (entry.serverId) {
        const api = await loadActionHistoryTransport()
        if (ownerRef.current !== requestOwner || !isActorReadScopeCurrent(readScope, false)) return false
        const response = direction === 'undo'
          ? await api.undoActionHistory(entry.serverId)
          : await api.redoActionHistory(entry.serverId)
        if (ownerRef.current !== requestOwner || !isActorReadScopeCurrent(readScope, false)) return false
        serverTransitioned = true
        // applied:true means the Worker replayed the reversal itself (K1) --
        // the closure must not mutate again; a refresh-only callback (if the
        // consumer supplied one) re-pulls the page instead.
        serverApplied = !!(response && typeof response === 'object' && (response as { applied?: unknown }).applied)
        const kept = (response as { kept?: string[] } | null)?.kept
        if (kept?.length) notify?.(await api.keptNotice(kept), 'warning')
        refreshServerItems()
      }
      const replay = resolveReplayAction({ serverApplied, refresh: entry.refresh, action })
      await Promise.resolve(replay ? replay() : undefined)
      if (ownerRef.current !== requestOwner || !isActorReadScopeCurrent(readScope, false)) return false
      if (direction === 'undo') {
        setUndoStack((current) => current.filter((item) => item.id !== entry.id))
        setRedoStack((current) => [...current.slice(-(Math.max(1, limit) - 1)), entry])
        if (entry.serverId && !serverTransitioned) loadActionHistoryTransport().then((api) => api.updateActionHistory(entry.serverId!, { status: 'redoable' })).then(refreshServerItems).catch(() => {})
      } else {
        setRedoStack((current) => current.filter((item) => item.id !== entry.id))
        setUndoStack((current) => [...current.slice(-(Math.max(1, limit) - 1)), entry])
        if (entry.serverId && !serverTransitioned) loadActionHistoryTransport().then((api) => api.updateActionHistory(entry.serverId!, { status: 'undoable' })).then(refreshServerItems).catch(() => {})
      }
      return true
    } catch (error) {
      if (ownerRef.current !== requestOwner || !isActorReadScopeCurrent(readScope, false)) return false
      const committed = direction === 'redo' ? committedGroupRedo(error, entry.serverId) : null
      if (direction === 'redo' && isCommittedGroupRedo(error)) {
        setUndoStack(current => current.filter(item => item.id !== entry.id))
        setRedoStack(current => current.filter(item => item.id !== entry.id))
        if (committed) {
          setServerItems(current => [{ id: committed.history_id, label: entry.label, status: 'recorded', reversible: false, pending_redo: committed },
            ...current.filter(item => String(item.id) !== String(committed.history_id))])
        }
        setServerItemsRequested(true)
        refreshServerItems()
        notify?.(getErrorMessage(error, ''), 'error')
        return false
      }
      // The Worker refused before flipping the row (serverTransitioned is still false) because the row is not in the
      // state this tab expected: another session's result is on it, so no status is written over it. Re-read the
      // recorded history, drop this tab's copy of the entry (its closure can no longer be applied, and Undo/Redo would
      // be refused the same way every time) and say so. A stale code raised by the CLOSURE, after this tab flipped the
      // row itself, is not that case and falls through to restore the status it flipped from.
      if (!serverTransitioned && isStaleHistoryRefusal(error)) {
        setUndoStack((current) => current.filter((item) => item.id !== entry.id))
        setRedoStack((current) => current.filter((item) => item.id !== entry.id))
        refreshServerItems()
      } else if (entry.serverId) {
        const fallbackStatus = direction === 'undo' ? 'undoable' : 'redoable'
        const nextStatus = serverTransitioned ? fallbackStatus : 'failed'
        loadActionHistoryTransport().then((api) => api.updateActionHistory(entry.serverId!, {
          status: nextStatus,
          last_error: getErrorMessage(error, ''),
        })).then(refreshServerItems).catch(() => {})
      }
      notify?.(getErrorMessage(error, `Unable to ${direction} that action right now.`), 'error')
      return false
    } finally {
      if (ownerRef.current === requestOwner && isActorReadScopeCurrent(readScope, false)) setBusy('')
    }
  }, [busy, limit, notify, redoStack, owner, refreshServerItems, undoStack])

  const undo = useCallback((entryId: string | number | null = null) => runEntry('undo', entryId), [runEntry])
  const redo = useCallback((entryId: string | number | null = null) => runEntry('redo', entryId), [runEntry])

  // K1 slice 2: reverse a SERVER row that has no live closure here -- an
  // action recorded before this page loaded (or by another tab/user, for an
  // admin). Only offered by the UI for rows the server marked
  // server_replayable; require_applied makes that authoritative -- if no
  // registered applier can replay the payload, the server refuses without
  // flipping the status, so a reversal is never recorded that didn't happen.
  // Page data catches up through the applier's own broadcast, so no refresh
  // closure is needed (there is none to have -- that's the point).
  const runServerEntry = useCallback(async (direction: ActionDirection, serverId: ActionHistoryId, label = '', receiptOnly = false): Promise<boolean> => {
    if (!serverId || busy) return false
    const requestOwner = owner
    setBusy(direction)
    try {
      const api = await loadActionHistoryTransport()
      if (ownerRef.current !== requestOwner || !isActorReadScopeCurrent(readScope, false)) return false
      if (navigator.onLine === false && !(await api.confirmServerReachable())) throw new Error('Connect to the server to replay history.')
      const item = serverItems.find(item => String(item.id) === String(serverId))
      const pending = pendingGroupRedo(item?.pending_redo, serverId)
      if (receiptOnly && (!pending || direction !== 'redo' || item?.status !== 'recorded' || item.reversible !== false)) return false
      const payload = item?.[direction === 'undo' ? 'undo_payload' : 'redo_payload'] as Record<string, unknown> | undefined
      const replayRequest = buildServerReplayRequest(payload)
      if (receiptOnly && pending) replayRequest.expected_generation = pending.expected_generation
      if (ownerRef.current !== requestOwner || !isActorReadScopeCurrent(readScope, false)) return false
      const response = payload?.applier === 'stock.transfer'
        ? await executeTransferReplay(window.sessionStorage, scopedWorkDraftKey('transfer_history_pending'), {
          serverId, direction, operationId: String(payload.operation_id || ''), generation: Number(payload.generation),
        }, (pending, body) => pending.direction === 'undo'
          ? api.undoActionHistory(pending.serverId, body) : api.redoActionHistory(pending.serverId, body))
        : direction === 'undo'
          ? await api.undoActionHistory(serverId, replayRequest)
          : await api.redoActionHistory(serverId, replayRequest)
      const applied = !!(response && typeof response === 'object' && (response as { applied?: unknown }).applied)
      if (ownerRef.current !== requestOwner || !isActorReadScopeCurrent(readScope, false)) return false
      if (!applied || (receiptOnly && (response as { processed_children?: unknown }).processed_children !== 0)) {
        notify?.(`Unable to ${direction} that action right now.`, 'error')
        return false
      }
      const updated = (response as { item?: ServerHistoryItem }).item
      if (updated) setServerItems((current) => current.map((row) => String(row.id) === String(updated.id) ? updated : row))
      refreshServerItems()
      refreshPageUnlessTold(scope)
      const kept = (response as { kept?: string[] }).kept
      if (kept?.length) notify?.(await api.keptNotice(kept), 'warning')
      else if (label) notify?.(label)
      return true
    } catch (error) {
      if (ownerRef.current !== requestOwner || !isActorReadScopeCurrent(readScope, false)) return false
      const committed = direction === 'redo' ? committedGroupRedo(error, serverId) : null
      if (committed) {
        setServerItems(current => current.map(item => String(item.id) === String(serverId) ? { ...item, pending_redo: committed } : item))
        refreshServerItems()
      }
      // The recorded row this list offered is no longer in the state the list shows: re-read it, so the dead row
      // stops being offered (this path writes no status of its own).
      if (isStaleHistoryRefusal(error)) refreshServerItems()
      notify?.(getErrorMessage(error, `Unable to ${direction} that action right now.`), 'error')
      return false
    } finally {
      if (ownerRef.current === requestOwner && isActorReadScopeCurrent(readScope, false)) setBusy('')
    }
  }, [busy, notify, owner, refreshServerItems, scope, serverItems])

  const undoServer = useCallback((serverId: ActionHistoryId, label = '') => runServerEntry('undo', serverId, label), [runServerEntry])
  const redoServer = useCallback((serverId: ActionHistoryId, label = '') => runServerEntry('redo', serverId, label), [runServerEntry])
  const checkReceipt = useCallback((serverId: ActionHistoryId) => runServerEntry('redo', serverId, '', true), [runServerEntry])

  // For an action whose Undo is only the server's row: an earlier page entry must not be what "Undo" then does.
  const forgetPageActions = useCallback(() => {
    setUndoStack([])
    setRedoStack([])
  }, [])

  return useMemo(() => ({
    forgetPageActions,
    busy,
    canUndo: undoStack.length > 0 && !busy,
    canRedo: redoStack.length > 0 && !busy,
    lastUndoLabel: undoStack[undoStack.length - 1]?.label || '',
    lastRedoLabel: redoStack[redoStack.length - 1]?.label || '',
    undoItems: undoStack,
    redoItems: redoStack,
    serverItems: enabled && cachedScopeRef.current === actorScope && isActorReadScopeCurrent(readScope) ? serverItems : [],
    isAdmin,
    userFilter,
    setUserFilter,
    userOptions: enabled && isAdmin && cachedScopeRef.current === actorScope && isActorReadScopeCurrent(readScope) ? userOptions : [],
    refreshServerItems,
    requestServerItems,
    pushAction,
    undo,
    redo,
    undoServer,
    redoServer,
    checkReceipt,
  }), [actorScope, enabled, busy, checkReceipt, forgetPageActions, isAdmin, pushAction, redo, redoServer, redoStack, refreshServerItems, requestServerItems, serverItems, undo, undoServer, undoStack, userFilter, userOptions])
}
