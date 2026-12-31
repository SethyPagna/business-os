// The reads of Notes > Messages. They stand beside the page and not under src/api/, whose files land in the chunk the
// storefront loads too. Nothing is kept: the list and the number are asked again each time.
import { apiFetch } from '../../api/http.ts'
import { appendQuery, buildQueryString } from '../../api/query.ts'
import type { PendingActionRow } from '../../api/reviewQueueTransport.ts'

/** 'mine' needs no review right. */
export type MessageScope = 'for_me' | 'mine' | 'all'

export function getMessageRequests(scope: MessageScope, page: number): Promise<{ data: PendingActionRow[]; has_more?: boolean }> {
  const query = buildQueryString({ page, ...(scope === 'all' ? { status: 'all' } : {}), ...(scope === 'for_me' ? { scope } : {}) })
  return apiFetch('GET', appendQuery(scope === 'mine' ? '/api/review/mine' : '/api/review', query)) as Promise<{ data: PendingActionRow[]; has_more?: boolean }>
}

export function getWaitingRequestCount(): Promise<{ count: number }> {
  return apiFetch('GET', '/api/review/waiting-count') as Promise<{ count: number }>
}
