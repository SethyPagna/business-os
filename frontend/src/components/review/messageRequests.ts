// The calls of Notes > Messages and of the Review page's middle answer. They stand beside the pages and not under src/api/,
// whose files land in the chunk the storefront loads too. Nothing is kept: the list and the number are asked again each time.
import { apiFetch } from '../../api/http.ts'
import { appendQuery, buildQueryString } from '../../api/query.ts'
import type { PendingActionRow } from '../../api/reviewQueueTransport.ts'

/** 'mine' needs no review right. */
export type MessageScope = 'for_me' | 'mine' | 'all'

export function getMessageRequests(scope: MessageScope, page: number): Promise<{ data: PendingActionRow[]; has_more?: boolean }> {
  const query = buildQueryString({ page, ...(scope === 'all' ? { status: 'all' } : {}), ...(scope === 'for_me' ? { scope } : {}) })
  return apiFetch('GET', appendQuery(scope === 'mine' ? '/api/review/mine' : '/api/review', query)) as Promise<{ data: PendingActionRow[]; has_more?: boolean }>
}

/** `count` is the number on the Messages tab; `returned` of it are this person's own requests, sent back to them. */
export function getWaitingRequestCount(): Promise<{ count: number; returned?: number }> {
  return apiFetch('GET', '/api/review/waiting-count') as Promise<{ count: number; returned?: number }>
}

const answer = (id: number, action: 'send-back' | 'resubmit' | 'withdraw', body: Record<string, unknown> = {}) =>
  apiFetch('POST', `/api/review/${encodeURIComponent(String(id))}/${action}`, body)

export const sendBackRequest = (id: number, reason: string) => answer(id, 'send-back', { reason })
export const sendRequestAgain = (id: number, line = '') => answer(id, 'resubmit', line ? { answer: line } : {})
export const withdrawRequest = (id: number) => answer(id, 'withdraw')
