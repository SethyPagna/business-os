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

/** The orders the other tab saved. While this tab waits for an answer, the order it has sent stays as this tab has it, also when the other tab no longer lists it. */
export function ordersFromOtherTab<T extends TabOrder>(mine: readonly T[], theirs: readonly T[], sending: boolean): T[] {
  const sent = sending ? mine.filter((order) => order.checkoutRequestId) : []
  const orders = theirs.map((order) => sent.find((own) => own.id === order.id) ?? order)
  return [...orders, ...sent.filter((own) => !theirs.some((order) => order.id === own.id))]
}
