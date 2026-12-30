import { apiFetch, cacheInvalidate, route } from './http.ts'
import { assertActorReadScope, assertActorSessionDispatchAllowed, type ActorReadScope } from './actorReadScope.ts'
import { appendQuery, buildQueryString, type QueryParams } from './query.ts'

// Frontend transport for the Review/Approval queue page
// (cloudflare/src/routes/reviewQueue.ts). Step (3) of the "Permissions UI
// redesign" item in progress.md -- the approval page itself. No local/
// offline mirror, same reasoning as feesTransport.ts: reviewing/approving
// a queued write isn't part of the POS checkout critical path, so a
// failed request while offline just surfaces as a normal error.

/** `ended`: nobody waits for the answer any more (a discount whose order was sold otherwise, changed or closed). */
export type PendingActionStatus = 'open' | 'approved' | 'rejected' | 'ended'

export type PendingActionRow = {
  id: number
  section: string
  action_type: string
  entity_type: string
  entity_id: number | null
  payload_json: string
  summary: string | null
  status: PendingActionStatus
  requested_by: number | null
  requested_by_name: string | null
  reviewed_by: number | null
  reviewed_by_name: string | null
  reviewed_at: string | null
  reject_reason: string | null
  created_at: string
  updated_at: string
}

export type PendingActionListParams = {
  status?: PendingActionStatus | 'all'
  section?: string
}

export function getPendingActions(params: PendingActionListParams = {}): Promise<{ data: PendingActionRow[] }> {
  const query = buildQueryString(params as QueryParams)
  return route(
    `review:list:${query || 'all'}`,
    () => apiFetch('GET', appendQuery('/api/review', query)),
    () => ({ data: [] }),
    { raceLocalFallback: false },
  ) as Promise<{ data: PendingActionRow[] }>
}

/** Notes > Messages: 30 requests a page, newest first. 'mine' needs no review right. */
export type MessageScope = 'for_me' | 'mine' | 'all'

export function getMessageRequests(scope: MessageScope, page: number): Promise<{ data: PendingActionRow[]; has_more?: boolean }> {
  const path = scope === 'mine' ? '/api/review/mine' : '/api/review'
  const query = buildQueryString({ page, ...(scope === 'all' ? { status: 'all' } : {}), ...(scope === 'for_me' ? { scope } : {}) })
  return route(
    `review:messages:${scope}:${page}`,
    () => apiFetch('GET', appendQuery(path, query)),
    () => ({ data: [] }),
    { raceLocalFallback: false },
  ) as Promise<{ data: PendingActionRow[]; has_more?: boolean }>
}

export function getWaitingRequestCount(): Promise<{ count: number }> {
  return route(
    'review:waiting-count',
    () => apiFetch('GET', '/api/review/waiting-count'),
    () => ({ count: 0 }),
    { raceLocalFallback: false },
  ) as Promise<{ count: number }>
}

export function getPendingAction(id: number): Promise<{ data: PendingActionRow }> {
  return route(
    `review:get-one:${id}`,
    () => apiFetch('GET', `/api/review/${encodeURIComponent(String(id))}`),
    null,
    { raceLocalFallback: false },
  ) as Promise<{ data: PendingActionRow }>
}

// A 501 ("no applier registered yet for this section/action/entity") and a
// 409 ("already reviewed by someone else") are both real, expected
// outcomes a caller should surface as-is rather than swallow -- apiFetch
// already throws on non-2xx with the server's own error message attached,
// same as every other write in this codebase.
//
// confirmMergeInto: the product the approver confirmed as the survivor of a queued rename that now matches it
// (409 review_merge_confirm_required names it). The Worker merges only into exactly that id, and only if the preview's
// fingerprint is still current; absent = not confirmed.
export type ApprovePendingActionResult = {
  success: boolean
  data: PendingActionRow
  // Set when the approval merged a renamed product into another (POST /api/review/:id/approve).
  merged_into?: { id: number | null; name: string | null }
  // The queued changes the merge did not apply to the kept product, as field names.
  rest_unapplied?: string[]
}

export function approvePendingAction(id: number, confirmMergeInto?: number, confirmFingerprint?: string): Promise<ApprovePendingActionResult> {
  return route(
    'review:approve',
    () => apiFetch('POST', `/api/review/${encodeURIComponent(String(id))}/approve`,
      confirmMergeInto === undefined ? undefined : { confirm_merge_into: confirmMergeInto, ...(confirmFingerprint ? { confirm_fingerprint: confirmFingerprint } : {}) }),
    null,
    true,
  ) as Promise<ApprovePendingActionResult>
}

export async function approveProductCreatePendingAction(id: number, scope: ActorReadScope): Promise<unknown> {
  assertActorSessionDispatchAllowed(scope)
  const response = await route('review:approve', async () => {
    assertActorSessionDispatchAllowed(scope)
    const result = await apiFetch('POST', `/api/review/${encodeURIComponent(String(id))}/approve`)
    assertActorReadScope(scope, false)
    return result
  }, null, { isWrite: true, writeScope: scope })
  assertActorReadScope(scope, false)
  return response
}

export async function reconcileProductCreatePendingAction(id: number, scope: ActorReadScope): Promise<{ data: PendingActionRow }> {
  assertActorSessionDispatchAllowed(scope)
  cacheInvalidate('review')
  const response = await route(`review:get-one:${id}`, async () => {
    assertActorSessionDispatchAllowed(scope)
    const result = await apiFetch('GET', `/api/review/${encodeURIComponent(String(id))}`)
    assertActorReadScope(scope, false)
    return result
  }, null, { raceLocalFallback: false }) as { data: PendingActionRow }
  assertActorReadScope(scope, false)
  return response
}

export function rejectPendingAction(id: number, reason?: string | null): Promise<{ success: boolean; data: PendingActionRow }> {
  return route(
    'review:reject',
    () => apiFetch('POST', `/api/review/${encodeURIComponent(String(id))}/reject`, reason ? { reason } : {}),
    null,
    true,
  ) as Promise<{ success: boolean; data: PendingActionRow }>
}
