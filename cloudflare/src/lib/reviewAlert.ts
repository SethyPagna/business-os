// One Telegram alert per review event (created, approved, rejected, resubmitted), sent after the write it announces
// committed. At most once: a replay, a refusal or a 409 sends nothing, and neither does a committed decision whose reply
// was lost. A message is a heading and up to four rows (Request, Merged, Reason, Lines, Requested by / By): usernames only,
// never money, a phone, an email or the request summary. A count task's alert (waiting, approved) adds Branch, Products and a Next step: no stock or cost.
// Reached through a global hook (installReviewAlerts, called from index.ts), not an import: reviewGate, reviewQueue and
// the products route are loaded in isolation by many tests, and an absent hook is a no-op.

import { getDb } from './db'
import { sendTelegramEventWhenOn } from './telegram'
import { firstCharacters, REVIEW_REQUEST_SEPARATOR, TASK_APPROVAL_STEP, type ReviewRequestPhrase } from './telegramLang'
import { deferRequestWork } from './requestDefer'
import { runBackground } from './requestMetrics'
import type { PendingActionRow } from './pendingActions'
import type { Env } from '../index'

export const REVIEW_ALERT_HOOK_KEY = 'business-os.review-alert.v1'

export type ReviewAlertKind = 'created' | 'approved' | 'rejected' | 'resubmitted'

/** The part of a pending_actions row an alert reads. `created` builds one before the row is read back. A count's approval (not a pending_actions row) names its session by id. */
export type ReviewAlertRow = Pick<PendingActionRow, 'section' | 'action_type' | 'entity_type' | 'payload_json' | 'requested_by_name'> & { entity_id: PendingActionRow['entity_id'] | string }

export type ReviewAlertEvent = {
  kind: ReviewAlertKind
  row: ReviewAlertRow
  /** The deciding account's USERNAME (actorSnapshot of the session user): approved and rejected only. */
  by?: string | null
  /** A rejection's reason, as the reviewer typed it. */
  reason?: string | null
  /** An approval that merged two products: the names the applier supplied. */
  merged?: { retired?: string | null; kept?: string | null } | null
  /** The record's name read BEFORE the change, for a record the change removes (an expense delete). */
  recordName?: string | null
  /** A count's end when the approver rejected some of its lines: how many lines were applied and how many rejected. */
  summary?: { applied: number; rejected: number } | null
  /** A count task's branch and product count, read once in the deferred compose (never given by the caller). */
  task?: { branch: string | null; products: number | null } | null
}

export type ReviewAlertHook = {
  /** Never rejects. Defers through the request scope, or awaits the send when there is none. */
  announce(env: Env, event: ReviewAlertEvent): Promise<void>
  /** Before an approval applies: the name of a record the approval is about to remove, else null with no read. */
  nameBeforeChange(env: Env, row: ReviewAlertRow): Promise<string | null>
}

// section:action:entity -> the fixed phrase; any other kind sends nothing. A native test pins that every applier in
// lib/reviewApply.ts is here or never approvable.
const REQUEST_PHRASES = new Map<string, ReviewRequestPhrase>([
  ['products:create:product', 'New product'],
  ['products:update:product', 'Edit product'],
  ['products:delete:product', 'Remove product'],
  ['products:conflict_mark:product', 'Confirm conflict'],
  ['fees:delete:fee', 'Delete expense'],
  ['inventory:update:inventory_reason', 'Edit stock reasons'],
  ['branches:update:branch', 'Edit branch'],
  ['pos:discount:sale', 'Discount'],
  // A submitted Inventory Check count waiting for an approver (every submission is born waiting): not an applier, it has its own decision route (lib/inventoryCheckApprovals.ts).
  ['inventory_checks:approve:count', 'Count approval'],
  // A count task that waits for approval, or was approved (routes/inventoryChecks.ts); its entity id is the task's session id.
  ['inventory_checks:approve:task', 'Count task'],
])
export const REVIEW_ALERT_REQUEST_KEYS: readonly string[] = [...REQUEST_PHRASES.keys()]

const requestKey = (row: Pick<ReviewAlertRow, 'section' | 'action_type' | 'entity_type'>): string => `${row.section}:${row.action_type}:${row.entity_type}`

export function reviewRequestPhrase(row: Pick<ReviewAlertRow, 'section' | 'action_type' | 'entity_type'>): ReviewRequestPhrase | null {
  return REQUEST_PHRASES.get(requestKey(row)) ?? null
}

// Each heading is a key of telegramLang.ts HEADINGS.
export const REVIEW_ALERT_HEADINGS: Record<ReviewAlertKind, string> = {
  created: '🕒 Review requested',
  approved: '✅ Review approved',
  rejected: '❌ Review rejected',
  resubmitted: '🔁 Review resubmitted',
}

export const REVIEW_NAME_MAX = 80
export const REVIEW_REASON_ALERT_MAX = 120

const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/** One line of plain text: direction controls are dropped (one could flip the row's order), other control characters and runs of whitespace become one space. */
function singleLine(value: unknown): string {
  return String(value ?? '').replace(BIDI_CONTROLS, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim()
}

/** An account name or a record name: one line, at most REVIEW_NAME_MAX characters. */
export function reviewAlertName(value: unknown): string | null {
  return firstCharacters(singleLine(value), REVIEW_NAME_MAX).trim() || null
}

/** A rejection reason: one line, at most REVIEW_REASON_ALERT_MAX characters, an ellipsis in the last place when cut. */
export function reviewAlertReason(value: unknown): string | null {
  const text = singleLine(value)
  if (!text) return null
  const characters = Array.from(text)
  return characters.length <= REVIEW_REASON_ALERT_MAX ? text : `${firstCharacters(text, REVIEW_REASON_ALERT_MAX - 1).trimEnd()}…`
}

function payloadName(row: ReviewAlertRow): string | null {
  try {
    const payload = JSON.parse(row.payload_json || 'null') as { name?: unknown } | null
    return payload && typeof payload === 'object' && typeof payload.name === 'string' ? reviewAlertName(payload.name) : null
  } catch { return null }
}

// One read, by the entity id the request carries. A product, expense or branch whose row is gone answers null.
const NAME_READS = new Map<string, string>([
  ['products:update:product', 'SELECT name FROM products WHERE id = @id'],
  ['products:delete:product', 'SELECT name FROM products WHERE id = @id'],
  ['products:conflict_mark:product', 'SELECT name FROM products WHERE id = @id'],
  ['fees:delete:fee', `SELECT COALESCE(NULLIF(trim(label), ''), fee_type) AS name FROM fees WHERE id = @id`],
  ['branches:update:branch', 'SELECT name FROM branches WHERE id = @id'],
  // A count is named by its branch; its id is the session's.
  ['inventory_checks:approve:count', 'SELECT b.name AS name FROM inventory_check_sessions s JOIN branches b ON b.id = s.branch_id WHERE s.id = @id'],
])
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/
const isTaskRow = (row: Pick<ReviewAlertRow, 'section' | 'action_type' | 'entity_type'>): boolean => requestKey(row) === 'inventory_checks:approve:task'

/** A count task's label (T-<n> and its title), branch and number of products: one read by the task's session id (at most the task's products are counted). */
async function readTaskFacts(env: Env, row: ReviewAlertRow): Promise<{ name: string | null; task: NonNullable<ReviewAlertEvent['task']> } | null> {
  if (!SESSION_ID.test(String(row.entity_id))) return null
  const found = await getDb(env).prepare(`SELECT s.task_no AS task_no, s.title AS title, b.name AS branch, (SELECT COUNT(*) FROM inventory_check_items i WHERE i.session_id = s.id) AS products
    FROM inventory_check_sessions s JOIN branches b ON b.id = s.branch_id WHERE s.id = @id`).get<{ task_no: number | null; title: unknown; branch: unknown; products: number | null }>({ id: String(row.entity_id) })
  if (!found) return null
  const title = reviewAlertName(found.title), number = Number(found.task_no)
  const label = [Number.isSafeInteger(number) && number > 0 ? `T-${number}` : null, title].filter(Boolean).join(' ')
  const products = Number(found.products)
  return { name: label || null, task: { branch: reviewAlertName(found.branch), products: Number.isSafeInteger(products) && products > 0 ? products : null } }
}

async function readRecordName(env: Env, row: ReviewAlertRow): Promise<string | null> {
  const key = requestKey(row)
  const sql = NAME_READS.get(key)
  const id = key === 'inventory_checks:approve:count' ? (SESSION_ID.test(String(row.entity_id)) ? String(row.entity_id) : 0) : Number(row.entity_id)
  if (!sql || (typeof id === 'number' && (!Number.isSafeInteger(id) || id <= 0))) return null
  try {
    return reviewAlertName((await getDb(env).prepare(sql).get<{ name?: unknown }>({ id }))?.name)
  } catch { return null }
}

/** The record's name with at most one read: a create's is in the request, a merge's is the kept product, a removal's was read before the change. */
async function recordNameFor(env: Env, event: ReviewAlertEvent): Promise<string | null> {
  const given = reviewAlertName(event.recordName)
  if (given) return given
  if (requestKey(event.row) === 'products:create:product') return payloadName(event.row)
  if (event.kind === 'approved') {
    const kept = reviewAlertName(event.merged?.kept)
    if (kept) return kept
  }
  return (await readRecordName(env, event.row)) ?? payloadName(event.row)
}

/** The message: a heading and at most four rows (see the header). Null for a request kind with no phrase. */
export function formatReviewAlert(event: ReviewAlertEvent, recordName: string | null): { heading: string; lines: string[] } | null {
  const phrase = reviewRequestPhrase(event.row)
  if (!phrase) return null
  const lines = [`Request: ${phrase}${recordName ? `${REVIEW_REQUEST_SEPARATOR}${recordName}` : ''}`]
  if (event.kind === 'approved') {
    const retired = reviewAlertName(event.merged?.retired)
    const kept = reviewAlertName(event.merged?.kept)
    if (retired && kept) lines.push(`Merged: ${retired} → ${kept}`)
    else if (retired || kept) lines.push(`Merged: ${retired || kept}`)
  }
  if (event.kind === 'rejected') {
    const reason = reviewAlertReason(event.reason)
    if (reason) lines.push(`Reason: ${reason}`)
  }
  if ((event.kind === 'approved' || event.kind === 'rejected') && event.summary && Number.isSafeInteger(event.summary.applied) && Number.isSafeInteger(event.summary.rejected)) {
    lines.push(`Lines: ${Math.max(0, event.summary.applied)} approved, ${Math.max(0, event.summary.rejected)} rejected`)
  }
  const forTask = isTaskRow(event.row)
  if (forTask && event.task?.branch) lines.push(`Branch: ${event.task.branch}`)
  if (forTask && event.kind === 'created' && event.task?.products) lines.push(`Products: ${event.task.products}`)
  const requestedBy = reviewAlertName(event.row.requested_by_name)
  if (requestedBy) lines.push(forTask ? `Counted by: ${requestedBy}` : `Requested by: ${requestedBy}`)
  if (event.kind === 'approved' || event.kind === 'rejected') {
    const by = reviewAlertName(event.by)
    if (by) lines.push(forTask ? `Approved by: ${by}` : `By: ${by}`)
  }
  if (forTask && event.kind === 'created') lines.push(`Next: ${TASK_APPROVAL_STEP}`)
  return { heading: REVIEW_ALERT_HEADINGS[event.kind], lines }
}

const secretFree = (text: string): string => text.replace(/bot\d+:[\w-]+/g, 'bot<redacted>')

/** Composes and sends one alert. Resolves false when nothing was sent; never throws. */
export async function sendReviewAlert(env: Env, event: ReviewAlertEvent): Promise<boolean> {
  try {
    return await sendTelegramEventWhenOn(env, 'reviews', async () => {
      if (!isTaskRow(event.row)) return formatReviewAlert(event, await recordNameFor(env, event))
      const facts = await readTaskFacts(env, event.row)
      return formatReviewAlert({ ...event, task: facts?.task ?? null }, facts?.name ?? null)
    }, { retryOnce: true })
  } catch (error) {
    console.warn(`[review-alert] ${event.kind} alert not sent:`, secretFree(error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error'))
    return false
  }
}

/** The announce side of the hook: deferred through the request scope, under its own background metrics label. */
export function announceReviewEvent(env: Env, event: ReviewAlertEvent): Promise<void> {
  return deferRequestWork(() => runBackground(env, 'review-alert', () => sendReviewAlert(env, event)))
}

export async function reviewNameBeforeChange(env: Env, row: ReviewAlertRow): Promise<string | null> {
  return requestKey(row) === 'fees:delete:fee' ? readRecordName(env, row) : null
}

/** Registers the hook lib/reviewGate.ts and routes/reviewQueue.ts look up. Called once, from index.ts. */
export function installReviewAlerts(): void {
  const hook: ReviewAlertHook = { announce: announceReviewEvent, nameBeforeChange: reviewNameBeforeChange }
  ;(globalThis as unknown as Record<symbol, ReviewAlertHook>)[Symbol.for(REVIEW_ALERT_HOOK_KEY)] = hook
}
