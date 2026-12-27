// The till open twice on one device (two tabs, or the installed app and the browser): both save the same orders to the same place.

type TabOrder = { id?: unknown; checkoutRequestId?: unknown }

/** What a look at the other tab's orders brought: the sentence about the order open here, 'other' when only the rest changed, '' when nothing did. */
export type OtherTabNews = 'pos_order_finished_elsewhere' | 'pos_order_changed_elsewhere' | 'other' | ''

/** The number of one sale. It is made with the first product of an order and stored with it, so that a second tab that still shows the order sends the same one
 *  and the server answers with the first sale. */
export function newSaleRequestId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `sale_${crypto.randomUUID()}`
    : `sale_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

const nameOf = (value: unknown) => String(value ?? '').trim()

/** How many pieces of each product: one product on two lines, or in another order, is the same. The product is read as the server reads it. */
function piecesOf(lines: unknown): string {
  const pieces = new Map<number, number>()
  for (const line of Array.isArray(lines) ? lines as Record<string, unknown>[] : []) {
    const product = Number(line.product_id || line.id)
    pieces.set(product, (pieces.get(product) ?? 0) + Number(line.quantity))
  }
  return JSON.stringify([...pieces].map(([id, count]) => [id, Math.round(count * 1e6)]).sort((a, b) => a[0] - b[0]))
}

/** Whether a saved sale is the one that was sent: the same customer, the same pieces of the same products, the same total. The server answers a number it knows
 *  with the sale it saved under it, and never looks whether the order was changed since that press. */
export function savedSaleIsSent(saved: Record<string, unknown>, sent: Record<string, unknown>): boolean {
  const customer = Number(sent.customer_id) || 0
  const sameCustomer = customer ? Number(saved.customer_id) === customer : !saved.customer_id && nameOf(saved.customer_name) === nameOf(sent.customer_name)
  const difference = Number(saved.total_usd) - Number(sent.total_usd)
  return sameCustomer && piecesOf(saved.items) === piecesOf(sent.items) && !(Math.abs(difference) >= 0.005)
}

/** The orders the other tab saved. While this tab waits for an answer, the order it has sent stays as this tab has it, also when the other tab no longer lists it. */
export function ordersFromOtherTab<T extends TabOrder>(mine: readonly T[], theirs: readonly T[], sending: boolean): T[] {
  const sent = sending ? mine.filter((order) => order.checkoutRequestId) : []
  const orders = theirs.map((order) => sent.find((own) => own.id === order.id) ?? order)
  return [...orders, ...sent.filter((own) => !theirs.some((order) => order.id === own.id))]
}
