import { useEffect, useRef, useState, type ReactNode } from 'react'
import { askForDiscount, endDiscountRequest, onRequestNews, readDiscountRequest, type DiscountRequest } from '../../api/discountRequestTransport.ts'
import { stampOfflineSaleOwner } from '../../api/offlineQueueOwnership.ts'
import type { DiscountedLine } from '../../utils/discountLimit.ts'
import type { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import DiscountRequestWindow, { type DiscountRequestWords } from './DiscountRequestWindow.tsx'
import { discountAskBody, discountAskRefusalText, discountState, discountTitle, type DiscountCartLine } from './discountRequest.ts'
import { newSaleRequestId } from './posOrderTabs.ts'

type Order = { id: string; cart: readonly DiscountCartLine[]; saleRequestId?: string; checkoutRequestId?: string; discountRequest?: DiscountRequest }

/** What was asked for left the order and stayed away this long: nobody needs to answer it. Shorter changes are a number being corrected. */
const STALE_MS = 3000

/**
 * The OK an order needs for a discount above the limit or a price below cost: the line above Complete Sale, the window that asks, and the answer when it comes. Nothing here
 * waits: the order stays open, and Complete Sale asks the server, which knows the answer also when this till did not hear it.
 */
export function useDiscountApproval({ orders, order, orderNumber, lines, quotes, keyOf, saleDiscountUsd, setting, branchId, exchangeRate, isAdmin, patchOrder, updatePrices, rereadLimit, askForPassword, notify, t }: {
  orders: readonly Order[]
  order: Order
  /** The order as its tab names it, for an answer that comes while another order is open. */
  orderNumber: (id: string) => string
  lines: readonly DiscountedLine[] | null
  quotes: Parameters<typeof discountAskBody>[1] | null
  keyOf: (line: DiscountCartLine) => string
  saleDiscountUsd: number
  setting: unknown
  branchId: number | null
  exchangeRate: number
  isAdmin: boolean
  patchOrder: (id: string, patch: { discountRequest?: DiscountRequest; saleRequestId?: string }) => void
  /** The server prices the order otherwise: takes the current prices into it. */
  updatePrices: (id: string) => Promise<void>
  /** The limit may have been changed while this till was open. */
  rereadLimit: () => void
  askForPassword: ReturnType<typeof useConfirmDialog>['askForPassword']
  notify: (text: string, kind: string) => void
  t: (key: string) => string
}): { line: ReactNode; window: ReactNode; stopsSale: () => boolean; refused: (error: unknown) => boolean } {
  const [asking, setAsking] = useState<{ orderId: string; percent: number | null } | null>(null)
  const [sending, setSending] = useState(false)
  const [refusal, setRefusal] = useState('')
  const state = isAdmin ? { kind: 'none' as const, percent: null, stale: false } : discountState(lines, saleDiscountUsd, setting, order.discountRequest)

  // The window can be closed while a slow server still thinks: its answer then belongs to the order and no longer to a window.
  const opened = useRef(0)
  const showWindow = (next: typeof asking) => { opened.current += 1; setRefusal(''); setSending(false); setAsking(next) }
  const openWindow = (percent: number | null) => showWindow({ orderId: order.id, percent })

  const ask = async (words: DiscountRequestWords & { admin_username?: string; currentPassword?: string }) => {
    if (!quotes) throw new Error('money_precision_unavailable')
    const saleNumber = order.saleRequestId || newSaleRequestId(), window = opened.current
    try {
      const request = await askForDiscount(stampOfflineSaleOwner({ ...discountAskBody({ cart: order.cart, branchId, saleDiscountUsd, exchangeRate, saleNumber }, quotes, keyOf), ...words }))
      patchOrder(order.id, { saleRequestId: saleNumber, discountRequest: request ?? undefined })
      if (opened.current === window) showWindow(null)
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== 'sale_pricing_quote_conflict') throw error
      await updatePrices(order.id)
      throw Object.assign(new Error('prices'), { code: 'discount_ask_prices_updated' })
    }
  }
  const send = async (words: DiscountRequestWords) => {
    const window = opened.current
    setSending(true); setRefusal('')
    try { await ask(words) } catch (error) { if (opened.current === window) { setRefusal(discountAskRefusalText(error, t)); setSending(false) } }
  }
  const confirmHere = (words: DiscountRequestWords) => askForPassword({ title: discountTitle(asking?.percent ?? null, t), otherAccount: true, confirmLabel: t('approve') }, async (currentPassword, username) => {
    try { await ask({ ...words, admin_username: username, currentPassword }); return null } catch (error) { return discountAskRefusalText(error, t) }
  })

  // The answer arrives with the live connection. Read again when the page was away from it, never on a clock.
  const now = useRef({ orders, notify, orderNumber, patchOrder, t })
  now.current = { orders, notify, orderNumber, patchOrder, t }
  useEffect(() => {
    const look = async (id?: number) => {
      for (const waiting of now.current.orders) {
        const asked = waiting.discountRequest
        if (asked?.status !== 'open' || (id !== undefined && id !== asked.id)) continue
        const answer = await readDiscountRequest(asked.id)
        const page = now.current
        if (!answer || answer.status === 'open' || page.orders.find((entry) => entry.id === waiting.id)?.discountRequest?.id !== asked.id) continue
        page.patchOrder(waiting.id, { discountRequest: answer })
        if (answer.status !== 'ended') page.notify(`${page.orderNumber(waiting.id)}: ${answerText(answer, page.t)}`, answer.status === 'approved' ? 'success' : 'error')
      }
    }
    void look()
    return onRequestNews((news) => { if (news?.status !== 'open') void look(news?.id) })
  }, [])

  // An order that was closed or asks for something else: its request is withdrawn, so that nobody answers it.
  const known = useRef(new Map<number, string>())
  useEffect(() => {
    const requests = new Map(orders.flatMap((entry) => entry.discountRequest ? [[entry.discountRequest.id, entry.discountRequest.status] as const] : []))
    for (const [id, status] of known.current) if (status === 'open' && !requests.has(id)) void endDiscountRequest(id)
    known.current = requests
  }, [orders])
  const staleId = state.stale && !order.checkoutRequestId ? order.id : ''
  useEffect(() => {
    if (!staleId) return undefined
    const timer = window.setTimeout(() => now.current.patchOrder(staleId, { discountRequest: undefined }), STALE_MS)
    return () => window.clearTimeout(timer)
  }, [staleId])

  const request = order.discountRequest
  const [text, tone] = state.kind === 'needed' ? [discountTitle(state.percent, t), 'text-amber-700 dark:text-amber-300']
    : state.kind === 'open' ? [[t('approval_waiting'), state.percent === null ? '' : `${state.percent}%`].filter(Boolean).join(' · '), 'text-amber-700 dark:text-amber-300']
      : state.kind === 'approved' ? [request ? answerText(request, t) : '', 'text-green-700 dark:text-green-400'] : [request ? answerText(request, t) : '', 'text-red-600 dark:text-red-400']
  const button = 'min-h-8 shrink-0 rounded-lg border border-gray-300 px-3 text-xs font-medium text-gray-700 dark:border-gray-600 dark:text-gray-200'
  const line = state.kind === 'none' ? null : (
    <div role="status" data-discount-approval={state.kind} className={`mb-1.5 flex items-center justify-between gap-2 text-xs font-medium max-md:ml-8 ${tone}`}>
      <span className="min-w-0 break-words">{text}</span>
      {order.checkoutRequestId || state.kind === 'approved' ? null : state.kind === 'open'
        ? <button type="button" className={button} onClick={() => patchOrder(order.id, { discountRequest: undefined })}>{t('cancel')}</button>
        : <button type="button" className={button} onClick={() => openWindow(state.percent)}>{t(state.kind === 'needed' ? 'approval_ask' : 'approval_ask_again')}</button>}
    </div>
  )
  return {
    line,
    window: asking && asking.orderId === order.id
      ? <DiscountRequestWindow title={discountTitle(asking.percent, t)} sending={sending} refusal={refusal} onSend={(words) => { void send(words) }} onHere={(words) => { void confirmHere(words) }} onClose={() => showWindow(null)} t={t} /> : null,
    stopsSale: () => {
      if (state.kind !== 'needed' && state.kind !== 'rejected') return false
      openWindow(state.percent)
      return true
    },
    refused: (error) => {
      const { code, params } = (error ?? {}) as { code?: string; params?: { percent?: number | null } }
      if (code !== 'discount_ok_required') return false
      rereadLimit()
      patchOrder(order.id, { discountRequest: undefined })
      openWindow(params?.percent ?? null)
      return true
    },
  }
}

function answerText(request: DiscountRequest, t: (key: string) => string): string {
  if (request.status === 'approved') return t('approval_given').replace('{name}', () => request.by || '')
  return request.why ? t('approval_rejected_why').replace('{reason}', () => request.why || '') : t('rejected')
}
