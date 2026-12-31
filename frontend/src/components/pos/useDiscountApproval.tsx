import { useEffect, useRef, useState, type ReactNode } from 'react'
import { askForDiscount, endDiscountRequest, onRequestNews, readDiscountRequest, type DiscountRequest } from '../../api/discountRequestTransport.ts'
import { stampOfflineSaleOwner } from '../../api/offlineQueueOwnership.ts'
import type { DiscountedLine } from '../../utils/discountLimit.ts'
import { priceText } from '../../utils/pricing.ts'
import type { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import DiscountRequestWindow, { type DiscountRequestWords } from './DiscountRequestWindow.tsx'
import { discountAskBody, discountAskRefusalText, discountState, discountStateText, discountTitle, type DiscountCartLine } from './discountRequest.ts'
import { newSaleRequestId } from './posOrderTabs.ts'

type Order = { id: string; cart: readonly DiscountCartLine[]; saleRequestId?: string; checkoutRequestId?: string; discountRequest?: DiscountRequest }

/** What was asked for left the order and stayed away this long: nobody needs to answer it. Shorter changes are a number being corrected. */
const STALE_MS = 3000

/** On the tab of an open order that is not on screen: its request was answered. The order itself says it in words. */
export function DiscountAnswerMark({ request, t }: { request: DiscountRequest | undefined; t: (key: string) => string }): ReactNode {
  if (request?.status !== 'approved' && request?.status !== 'rejected') return null
  const isYes = request.status === 'approved', label = t(request.status)
  return <span role="img" aria-label={label} title={label} data-discount-answer={request.status}
    className={`flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-white ${isYes ? 'bg-green-700' : 'bg-red-600'}`}>{isYes ? '✓' : '!'}</span>
}

/**
 * The OK an order needs for a discount above the limit or a price below cost: the line above Complete Sale, the window that asks, and the answer when it comes. Nothing here
 * waits: the order stays open, and Complete Sale asks the server, which knows the answer also when this till did not hear it.
 */
export function useDiscountApproval({ orders, order, lines, quotes, keyOf, saleDiscountUsd, setting, branchId, customerId, exchangeRate, isAdmin, patchOrder, setPrice, updatePrices, rereadLimit, askForPassword, notify, fmtUSD, t }: {
  orders: readonly Order[]
  order: Order
  lines: readonly DiscountedLine[] | null
  quotes: Parameters<typeof discountAskBody>[1] | null
  keyOf: (line: DiscountCartLine) => string
  saleDiscountUsd: number
  setting: unknown
  branchId: number | null
  customerId: number | string | null
  exchangeRate: number
  isAdmin: boolean
  patchOrder: (id: string, patch: { discountRequest?: DiscountRequest; saleRequestId?: string }) => void
  /** The price of one piece of that line, or without a line the discount on the whole sale. Null is the shop's own price, or no discount. */
  setPrice: (lineKey: string | null, usd: number | null) => void
  /** The server prices the order otherwise: takes the current prices into it. */
  updatePrices: (id: string) => Promise<void>
  /** The limit may have been changed while this till was open. */
  rereadLimit: () => void
  askForPassword: ReturnType<typeof useConfirmDialog>['askForPassword']
  notify: (text: string, kind: string) => void
  fmtUSD: (amount: number) => string
  t: (key: string) => string
}): { line: ReactNode; window: ReactNode; stopsSale: () => boolean; refused: (error: unknown) => boolean } {
  const [asking, setAsking] = useState<{ orderId: string; percent: number | null } | null>(null)
  const [sending, setSending] = useState(false)
  const [refusal, setRefusal] = useState('')
  const state = isAdmin ? { kind: 'none' as const, percent: null, stale: false } : discountState(lines, saleDiscountUsd, setting, order.discountRequest, Number(customerId) || null)

  // The window can be closed while a slow server still thinks: its answer then belongs to the order and no longer to a window.
  const opened = useRef(0)
  const showWindow = (next: typeof asking) => { opened.current += 1; setRefusal(''); setSending(false); setAsking(next) }
  const openWindow = (percent: number | null) => showWindow({ orderId: order.id, percent })

  const ask = async (words: DiscountRequestWords & { admin_username?: string; currentPassword?: string }) => {
    if (!quotes) throw new Error('money_precision_unavailable')
    const saleNumber = order.saleRequestId || newSaleRequestId(), window = opened.current
    try {
      const request = await askForDiscount(stampOfflineSaleOwner({ ...discountAskBody({ cart: order.cart, branchId, customerId, saleDiscountUsd, exchangeRate, saleNumber }, quotes, keyOf), ...words }))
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

  // The answer arrives with the live connection and shows in the order it belongs to. Read again when the page was away from it, never on a clock.
  const now = useRef({ orders, patchOrder })
  now.current = { orders, patchOrder }
  useEffect(() => {
    const look = async (id?: number) => {
      for (const waiting of now.current.orders) {
        const asked = waiting.discountRequest
        if (asked?.status !== 'open' || (id !== undefined && id !== asked.id)) continue
        const answer = await readDiscountRequest(asked.id)
        const page = now.current
        if (!answer || answer.status === 'open' || page.orders.find((entry) => entry.id === waiting.id)?.discountRequest?.id !== asked.id) continue
        page.patchOrder(waiting.id, { discountRequest: answer })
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
  // A yes stays with the order: a customer taken out by mistake and put back can still use it.
  const staleId = state.stale && !order.checkoutRequestId && order.discountRequest?.status !== 'approved' ? order.id : ''
  useEffect(() => {
    if (!staleId) return undefined
    const timer = window.setTimeout(() => now.current.patchOrder(staleId, { discountRequest: undefined }), STALE_MS)
    return () => window.clearTimeout(timer)
  }, [staleId])

  const answer = order.discountRequest?.answer
  const choosePrice = (approved: boolean) => {
    if (!answer) return
    const { sale, discount_usd: discount, lines: asked } = answer.asked
    if (sale) setPrice(null, approved ? discount : null)
    else setPrice(asked.find((entry) => entry.asked)?.key ?? '', approved ? answer.price_usd : null)
    if (!approved) patchOrder(order.id, { discountRequest: undefined })
  }
  const { text, note } = discountStateText(state, order.discountRequest, order.cart, { t, fmtUSD })
  const tone = state.kind === 'rejected' ? 'text-red-600 dark:text-red-400' : state.kind === 'approved' || state.kind === 'changed' ? 'text-green-700 dark:text-green-400' : 'text-amber-700 dark:text-amber-300'
  const button = (label: string, act: () => void) =>
    <button type="button" className="min-h-8 shrink-0 rounded-lg border border-gray-300 px-3 text-xs font-medium text-gray-700 dark:border-gray-600 dark:text-gray-200" onClick={act}>{label}</button>
  const line = state.kind === 'none' ? null : (
    <div role="status" data-discount-approval={state.kind} className={`mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs font-medium max-md:ml-8 ${tone}`}>
      <span className="min-w-0 max-w-full break-words">{text}{note ? <span className="block font-normal text-gray-700 dark:text-gray-200">{note}</span> : null}</span>
      {order.checkoutRequestId || state.kind === 'approved' ? null : state.kind === 'open' ? button(t('cancel'), () => patchOrder(order.id, { discountRequest: undefined }))
        : state.kind === 'changed' ? <span className="flex flex-wrap gap-2">{button(t('approval_use_price').replace('{price}', () => priceText(fmtUSD, answer!.price_usd)), () => choosePrice(true))}{button(t('approval_normal_price'), () => choosePrice(false))}</span>
          : button(t(state.kind === 'needed' ? 'approval_ask' : 'approval_ask_again'), () => openWindow(state.percent))}
    </div>
  )
  return {
    line,
    window: asking && asking.orderId === order.id
      ? <DiscountRequestWindow title={discountTitle(asking.percent, t)} sending={sending} refusal={refusal} onSend={(words) => { void send(words) }} onHere={(words) => { void confirmHere(words) }} onClose={() => showWindow(null)} t={t} /> : null,
    stopsSale: () => {
      if (state.kind === 'changed') { notify(t('approval_choose_price'), 'error'); return true }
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
