import { STORAGE_KEYS } from '../constants.ts'
import { WORK_DRAFT_SCHEMA, announceNewerRecord, inspectWorkDraftRecord } from './persistedRecordSchema.ts'

// F3 (Part 424, slice 1): the ONE draft store behind every in-progress
// flow -- extracted from ProductForm's Part-388 "Canva-level" persistence
// so add-product, fast stock-in (batch-in), and any future detail tab all
// persist the same way instead of each growing its own localStorage
// dialect. Deliberately framework-free (plain functions, no hooks), same
// reasoning as utils/dirtyWork.ts: modals, pages, and contexts can all
// reach it without prop-drilling; components wire their own effects.
//
// Contract (unchanged from Part 388):
//   - a draft is { at, data } under one key; writes are debounced by the
//     caller (scheduleWorkDraftWrite returns the cancel);
//   - restore drops a draft older than the server's own updated_at when
//     one is given -- never resurrect stale edits over newer server data;
//   - storage being full/blocked/unavailable is ALWAYS non-fatal: the
//     flow still works, it just doesn't survive a reload;
//   - the envelope carries the schema of the build that wrote it. A draft
//     from a NEWER build (a rollback, a second tab on the new build) is not
//     read under this build's rules and is neither overwritten nor deleted
//     by it (utils/persistedRecordSchema.ts); the person is told once.

export type WorkDraft<T> = { at: number; data: T }

type PendingWorkDraft = {
  data: unknown
  timer: number
}

const pendingWorkDrafts = new Map<string, PendingWorkDraft>()
let lifecycleFlushInstalled = false

function storedDraftIsNewer(key: string): boolean {
  try {
    if (inspectWorkDraftRecord(localStorage.getItem(key)) !== 'newer') return false
    announceNewerRecord('draft')
    return true
  } catch { return false }
}

function persistWorkDraft<T>(key: string, data: T): void {
  try {
    if (storedDraftIsNewer(key)) return
    localStorage.setItem(key, JSON.stringify({ schema: WORK_DRAFT_SCHEMA, at: Date.now(), data }))
  } catch { /* full/blocked -- non-fatal */ }
}

function installLifecycleFlush(): void {
  if (lifecycleFlushInstalled || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  lifecycleFlushInstalled = true

  // iOS can freeze or terminate a Home Screen web app immediately after it
  // moves to the background. A debounced localStorage write is therefore not
  // allowed to depend on its timer getting another turn. pagehide also covers
  // Safari's back-forward cache path; visibilitychange covers app switching.
  window.addEventListener('pagehide', flushPendingWorkDrafts)
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushPendingWorkDrafts()
    })
  }
}

function workDraftIdentity(baseKey: string) {
  let userId = 'anonymous'
  let organizationId = 'default'
  try {
    const rawUser = sessionStorage.getItem(STORAGE_KEYS.USER) || localStorage.getItem(STORAGE_KEYS.USER) || ''
    const user = rawUser ? JSON.parse(rawUser) as Record<string, unknown> : {}
    userId = String(user.id || user.username || 'anonymous').replace(/[^a-z0-9_-]+/gi, '_')
    organizationId = String(user.organization_public_id || user.organizationId || user.organization_id || 'default').replace(/[^a-z0-9_-]+/gi, '_')
  } catch {}
  const cleanBase = String(baseKey || 'draft').replace(/[^a-z0-9_-]+/gi, '_')
  return { organizationId, userId, cleanBase }
}

const SCOPED_DRAFT_PREFIX = 'businessos_draft_v2_'
const SCOPED_DRAFT_AUTHORITY_END = '%22%5D_'

/** An account stored without an organisation is keyed 'default'. When it gets one (migration 0336), its unsent drafts move to the new key,
 *  or they would sit unseen under the old one. A draft already under the new key is never overwritten. */
export function adoptOrganizationForWorkDrafts(userId: unknown, organizationId: unknown): number {
  const user = String(userId ?? '').replace(/[^a-z0-9_-]+/gi, '_')
  const organization = String(organizationId ?? '').replace(/[^a-z0-9_-]+/gi, '_')
  if (!user || !organization || organization === 'default') return 0
  let moved = 0
  try {
    const keys: string[] = []
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (key?.startsWith(SCOPED_DRAFT_PREFIX)) keys.push(key)
    }
    for (const key of keys) {
      const end = key.indexOf(SCOPED_DRAFT_AUTHORITY_END, SCOPED_DRAFT_PREFIX.length)
      if (end < 0) continue
      const authority = (() => { try { return JSON.parse(decodeURIComponent(key.slice(SCOPED_DRAFT_PREFIX.length, end + 6))) as unknown } catch { return null } })()
      if (!Array.isArray(authority) || authority.length !== 4 || authority[2] !== 'default' || authority[3] !== user) continue
      const target = `${SCOPED_DRAFT_PREFIX}${encodeURIComponent(JSON.stringify([authority[0], authority[1], organization, user]))}${key.slice(end + 6)}`
      if (localStorage.getItem(target) !== null) continue
      const value = localStorage.getItem(key)
      if (value === null) continue
      localStorage.setItem(target, value)
      if (localStorage.getItem(target) === value) { localStorage.removeItem(key); moved += 1 }
    }
  } catch { /* storage blocked or full: the drafts stay where they are */ }
  return moved
}

export function hasUnscopedWorkDraft(baseKey: string): boolean {
  const { organizationId, userId, cleanBase } = workDraftIdentity(baseKey)
  try { return localStorage.getItem(`businessos_draft_${organizationId}_${userId}_${cleanBase}`) !== null } catch { return false }
}

export function scopedWorkDraftKey(baseKey: string): string {
  const { organizationId, userId, cleanBase } = workDraftIdentity(baseKey)
  let origin = ''
  let server = ''
  try { origin = window.location?.origin || '' } catch {}
  try {
    const configured = localStorage.getItem(STORAGE_KEYS.SYNC_SERVER) || origin
    server = new URL(configured, origin || undefined).origin
  } catch {}
  const authority = encodeURIComponent(JSON.stringify([origin, server, organizationId, userId]))
  return `businessos_draft_v2_${authority}_${cleanBase}`
}

export function flushPendingWorkDrafts(): void {
  for (const [key, pending] of pendingWorkDrafts) {
    window.clearTimeout(pending.timer)
    pendingWorkDrafts.delete(key)
    persistWorkDraft(key, pending.data)
  }
}

// Flush exactly one form's pending debounce. Components use this from their
// unmount/key-change cleanup so a minimize/close cannot lose the last edit,
// without turning the ordinary per-change cleanup into a synchronous write.
export function flushPendingWorkDraft(key: string): boolean {
  const pending = pendingWorkDrafts.get(key)
  if (!pending) return false
  window.clearTimeout(pending.timer)
  pendingWorkDrafts.delete(key)
  persistWorkDraft(key, pending.data)
  return true
}

export function readWorkDraft<T>(key: string, options?: { notOlderThanMs?: number }): WorkDraft<T> | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    if (inspectWorkDraftRecord(raw) === 'newer') {
      announceNewerRecord('draft')
      return null
    }
    const parsed = JSON.parse(raw) as { at?: number; data?: T; form?: T }
    // `form` is Part 388's original field name for the product draft --
    // accepted on read so existing saved drafts survive this extraction.
    const data = (parsed?.data ?? parsed?.form) as T | undefined
    if (data == null) {
      localStorage.removeItem(key)
      return null
    }
    const at = Number(parsed?.at) || 0
    const floor = Number(options?.notOlderThanMs) || 0
    if (floor && at <= floor) {
      localStorage.removeItem(key)
      return null
    }
    return { at, data }
  } catch {
    return null
  }
}

export function writeWorkDraft<T>(key: string, data: T): void {
  const pending = pendingWorkDrafts.get(key)
  if (pending) window.clearTimeout(pending.timer)
  pendingWorkDrafts.delete(key)
  persistWorkDraft(key, data)
}

export function clearUnchangedWorkDraft(key: string, expected: WorkDraft<unknown> | null): boolean {
  flushPendingWorkDraft(key)
  const current = readWorkDraft<unknown>(key)
  if (current?.at !== expected?.at || JSON.stringify(current?.data) !== JSON.stringify(expected?.data)) return false
  clearWorkDraft(key)
  return true
}

export function clearWorkDraft(key: string): void {
  const pending = pendingWorkDrafts.get(key)
  if (pending) window.clearTimeout(pending.timer)
  pendingWorkDrafts.delete(key)
  try {
    if (storedDraftIsNewer(key)) return
    localStorage.removeItem(key)
  } catch { /* fine */ }
}

/**
 * Debounced write; returns the cancel for the caller's effect cleanup.
 * 800ms matches Part 388's cadence -- fast enough that a crash loses at
 * most a keystroke or two, slow enough not to hammer storage per key.
 */
export function scheduleWorkDraftWrite<T>(key: string, data: T, delayMs = 800): () => void {
  installLifecycleFlush()
  const previous = pendingWorkDrafts.get(key)
  if (previous) window.clearTimeout(previous.timer)

  const pending: PendingWorkDraft = {
    data,
    timer: window.setTimeout(() => {
      if (pendingWorkDrafts.get(key) !== pending) return
      pendingWorkDrafts.delete(key)
      persistWorkDraft(key, data)
    }, delayMs),
  }
  pendingWorkDrafts.set(key, pending)

  return () => {
    if (pendingWorkDrafts.get(key) !== pending) return
    window.clearTimeout(pending.timer)
    pendingWorkDrafts.delete(key)
  }
}
