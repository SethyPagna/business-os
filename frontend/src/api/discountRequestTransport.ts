import type { DiscountAsked } from '../utils/discountLimit.ts'
import type { DiscountFacts, DiscountOutcome } from '../utils/discountRequestText.ts'
import { FOREGROUND_RESUME_REASON } from '../utils/permissionRefreshAccumulator.ts'
import { apiFetch } from './http.ts'

// A discount the cashier may not give alone (cloudflare/src/lib/discountApproval.ts). The till asks, somebody else answers on another device. Nobody waits long for a slow
// server here: the order stays open meanwhile and can be sold without the discount.
const TIMEOUT_MS = 15_000

export type DiscountRequest = {
  id: number; status: 'open' | 'approved' | 'rejected' | 'ended'; by: string | null; why: string | null; percent: number | null; asked: DiscountAsked | null
  /** Whom it was asked for; null is nobody in particular. */
  customer_id: number | null
  /** Approved at another price: `asked` is the order that may be sold with it. The price is of one piece, or of the whole sale when the discount is on it. */
  answer?: { price_usd: number; percent: number | null; note: string | null; asked: DiscountAsked } | null
}
export type DiscountApprover = { id: number; name: string }
/** A request as people read it. `below_cost` is only there for an account that may see costs, the customer for one that may answer. */
export type WaitingDiscount = DiscountFacts & {
  id: number; requested_by: string | null; branch_name: string | null; created_at: string; below_cost?: boolean
  /** Whether another price can be answered, and the highest one. One number cannot answer several prices. */
  can_change: boolean; highest_usd: number | null
  outcome: DiscountOutcome; answer?: { price_usd: number; percent: number | null; note: string | null }; receipt_number?: string
}

const read = (path: string) => apiFetch('GET', path, undefined, TIMEOUT_MS)
const send = (path: string, body: Record<string, unknown>) => apiFetch('POST', path, body, TIMEOUT_MS, { changesNoRecord: true })

/** Null when nothing in the order needs an OK any more. */
export async function askForDiscount(body: Record<string, unknown>): Promise<DiscountRequest | null> {
  return (await send('/api/sales/discount-requests', body) as { request?: DiscountRequest | null }).request ?? null
}

/** The till's own request. Null when the server could not be asked; one that is not of the signed-in person counts as ended. */
export async function readDiscountRequest(id: number): Promise<DiscountRequest | null> {
  try {
    return (await read(`/api/sales/discount-requests/${id}`) as { request?: DiscountRequest }).request ?? null
  } catch (error) {
    return (error as { status?: unknown } | null)?.status === 404 ? { id, status: 'ended', by: null, why: null, percent: null, asked: null, customer_id: null } : null
  }
}

/** Tells the approvers that nobody waits any more. A request that cannot be ended now ends by itself. */
export async function endDiscountRequest(id: number): Promise<void> {
  try { await send(`/api/sales/discount-requests/${id}/end`, {}) } catch { /* it ends by itself within the hour */ }
}

export async function listDiscountApprovers(): Promise<DiscountApprover[]> {
  return (await read('/api/sales/discount-approvers') as { approvers?: DiscountApprover[] }).approvers ?? []
}

export async function listWaitingDiscounts(): Promise<WaitingDiscount[]> {
  return (await read('/api/sales/discount-requests') as { requests?: WaitingDiscount[] }).requests ?? []
}

/** No, yes, or yes at another price. */
export type DiscountAnswer = { reject: string } | { price_usd?: number; note?: string }
export async function answerDiscountRequest(id: number, answer: DiscountAnswer): Promise<void> {
  if ('reject' in answer) await send(`/api/review/${id}/reject`, answer.reject ? { reason: answer.reject } : {})
  else await send(`/api/review/${id}/approve`, answer)
}

export type RequestNews = { id: number; status: string; discount: boolean }

/** Calls `onNews` with each request that another device asked, answered or ended, and with null when one may have been missed: the connection or the page was away. Never on a clock. */
export function onRequestNews(onNews: (news: RequestNews | null) => void): () => void {
  let dropped = true
  const onUpdate = (event: Event) => {
    const detail = (event as CustomEvent<{ channel?: string; reason?: string; payload?: { id?: unknown; status?: unknown; action?: unknown } | null } | null>).detail
    if (detail?.channel !== 'pendingActions') return
    if (detail.payload) onNews({ id: Number(detail.payload.id), status: String(detail.payload.status), discount: detail.payload.action === 'discount' })
    else if (detail.reason !== FOREGROUND_RESUME_REASON) onNews(null)
  }
  const onStatus = (event: Event) => {
    const connected = (event as CustomEvent<{ connected?: boolean } | null>).detail?.connected === true
    if (connected && dropped) onNews(null)
    dropped = !connected
  }
  window.addEventListener('sync:update', onUpdate)
  window.addEventListener('sync:status', onStatus)
  return () => { window.removeEventListener('sync:update', onUpdate); window.removeEventListener('sync:status', onStatus) }
}
