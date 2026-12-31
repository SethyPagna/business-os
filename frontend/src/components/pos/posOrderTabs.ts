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

/** Whether a saved sale is the one that was sent: the same customer and the same pieces of the same products. The server answers a number it knows with the sale
 *  it saved under it, and never looks whether the order was changed since that press. Another total is still that sale: sold again, the goods would leave twice. */
export function savedSaleIsSent(saved: Record<string, unknown>, sent: Record<string, unknown>): boolean {
  const customer = Number(sent.customer_id) || 0
  const sameCustomer = customer ? Number(saved.customer_id) === customer : !saved.customer_id && nameOf(saved.customer_name) === nameOf(sent.customer_name)
  return sameCustomer && piecesOf(saved.items) === piecesOf(sent.items)
}

/** How a sale was paid, read the same way from a saved sale and from a sent one. */
function paidAs(sale: Record<string, unknown>) {
  let details = sale.payment_details
  if (typeof details === 'string') try { details = JSON.parse(details) } catch { details = [] }
  const rows = new Map<string, { usd: number; khr: number }>()
  for (const row of Array.isArray(details) ? details as Record<string, unknown>[] : []) {
    const method = nameOf(row?.method), usd = Math.round((Number(row?.amount_usd) || 0) * 100), khr = Math.round(Number(row?.amount_khr) || 0)
    if (!method || (usd <= 0 && khr <= 0)) continue
    const sum = rows.get(method) ?? { usd: 0, khr: 0 }
    rows.set(method, { usd: sum.usd + usd, khr: sum.khr + khr })
  }
  // Change the cashier did not type is one amount worked out in both currencies: only its dollars count.
  const typedChange = Boolean(sale.change_is_actual)
  return {
    rows, typedChange,
    change: { usd: Math.round((Number(sale.change_usd) || 0) * 100), khr: typedChange ? Math.round(Number(sale.change_khr) || 0) : 0 },
  }
}

/** The same goods for the same customer, but saved with another total, payment, status, change or delivery than the one sent now: what differs, as saved and as
 *  sent. Null when nothing does. `words.status` names the status of either sale. */
export function savedSalePaidOtherwise(savedSale: Record<string, unknown>, sentSale: Record<string, unknown>, words: {
  status: (sale: Record<string, unknown>) => string; change: string; delivery: string; noDelivery: string; storePays: string
  usd: (amount: number) => string; khr: (amount: number) => string
}): { saved: string; sent: string } | null {
  const saved = paidAs(savedSale), sent = paidAs(sentSale)
  // A request without a status is saved as completed.
  const statuses = [savedSale, sentSale].map((sale) => words.status({ ...sale, sale_status: sale.sale_status || 'completed' }))
  const money = ({ usd, khr }: { usd: number; khr: number }) => [usd > 0 ? words.usd(usd / 100) : '', khr > 0 ? words.khr(khr) : ''].filter(Boolean).join(' + ')
  const methods = (side: typeof saved) => [...side.rows.keys()].sort().join('\n')
  const sum = (side: typeof saved) => [...side.rows.values()].reduce((all, row) => [all[0] + row.usd, all[1] + row.khr], [0, 0]).join()
  const amounts = (side: typeof saved) => [...side.rows].map(([method, row]) => `${method}\n${row.usd}\n${row.khr}`).sort().join('\n')
  const parts: [string, string][] = []
  if (statuses[0] !== statuses[1]) parts.push([statuses[0], statuses[1]])
  const totals = [Number(savedSale.total_usd), Number(sentSale.total_usd)]
  const otherTotal = Math.abs(totals[0] - totals[1]) >= 0.005 && words.usd(totals[0]) !== words.usd(totals[1])
  if (otherTotal) parts.push([words.usd(totals[0]), words.usd(totals[1])])
  // Each paid in one row, exactly its own total: the totals already say the amounts.
  const paidItsTotal = otherTotal && [saved, sent].every((side, index) => side.rows.size === 1 && sum(side) === `${Math.round(totals[index] * 100)},0`)
  if (amounts(saved) !== amounts(sent) && !(paidItsTotal && methods(saved) === methods(sent))) {
    // The names say it when only the method differs; otherwise the amounts belong with them.
    const inFull = saved.rows.size > 0 && sent.rows.size > 0 ? methods(saved) === methods(sent) || (sum(saved) !== sum(sent) && !paidItsTotal) : !parts.length
    const text = (side: typeof saved) => [...side.rows].map(([method, row]) => inFull ? `${method} ${money(row)}` : method).join(' + ')
    parts.push([text(saved), text(sent)])
  }
  if ((saved.typedChange || sent.typedChange) && (saved.change.usd !== sent.change.usd || saved.change.khr !== sent.change.khr)) {
    const text = (side: typeof saved) => money(side.change) ? `${words.change} ${money(side.change)}` : ''
    parts.push([text(saved), text(sent)])
  }
  // A driver is named only when it is another one: a contact may have a new name since.
  const otherDriver = (Number(savedSale.delivery_contact_id) || 0) !== (Number(sentSale.delivery_contact_id) || 0)
  const delivery = (sale: Record<string, unknown>) => {
    if (!Number(sale.is_delivery)) return words.noDelivery
    const fee = Math.round((Number(sale.delivery_fee_usd) || 0) * 100) / 100
    return [words.delivery, otherDriver ? nameOf(sale.delivery_contact_name) : '', fee > 0 ? words.usd(fee) : '', fee > 0 && sale.delivery_fee_paid_by === 'store' ? `(${words.storePays})` : ''].filter(Boolean).join(' ')
  }
  if (delivery(savedSale) !== delivery(sentSale)) parts.push([delivery(savedSale), delivery(sentSale)])
  if (!parts.length) return null
  const side = (index: 0 | 1) => parts.map((part) => part[index]).filter(Boolean).join(', ') || statuses[index]
  return { saved: side(0), sent: side(1) }
}

/** The orders the other tab saved. While this tab waits for an answer, the order it has sent stays as this tab has it, also when the other tab no longer lists it. */
export function ordersFromOtherTab<T extends TabOrder>(mine: readonly T[], theirs: readonly T[], sending: boolean): T[] {
  const sent = sending ? mine.filter((order) => order.checkoutRequestId) : []
  const orders = theirs.map((order) => sent.find((own) => own.id === order.id) ?? order)
  return [...orders, ...sent.filter((own) => !theirs.some((order) => order.id === own.id))]
}
