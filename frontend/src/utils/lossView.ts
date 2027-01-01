import { useSyncExternalStore } from 'react'
import { unitsWithoutCost, withoutCostText } from './lossUnits.ts'

// Stock that left without a sale, at cost: broken, lost, or an old removal nobody sorted (owner, 27 Dec 2026).
// Dashboard, Reports and Sales share one choice, "Include losses": revenue and profit as sold, or with the losses taken off. It is kept on the device.
// The server sends the figures only to a person who may see cost; without them there is no loss, no switch and no other label anywhere.

type Row = Record<string, unknown>
type Translate = (key: string, fallback: string, khmerFallback?: string) => string

export const INCLUDE_LOSSES_STORAGE_KEY = 'bos:ui:include-losses'
const listeners = new Set<() => void>()
/** Held here only where the device keeps nothing (storage is blocked): until the page is closed. */
let chosen: boolean | null = null

export function readIncludeLosses(): boolean {
  if (chosen !== null) return chosen
  try {
    return window.localStorage.getItem(INCLUDE_LOSSES_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function writeIncludeLosses(include: boolean): void {
  try {
    window.localStorage.setItem(INCLUDE_LOSSES_STORAGE_KEY, include ? '1' : '0')
    chosen = null
  } catch {
    chosen = include
  }
  for (const notify of [...listeners]) notify()
}

function subscribe(notify: () => void): () => void {
  const fromOtherTab = (event: StorageEvent) => {
    if (event.key !== INCLUDE_LOSSES_STORAGE_KEY && event.key !== null) return
    chosen = null
    notify()
  }
  listeners.add(notify)
  window.addEventListener('storage', fromOtherTab)
  return () => {
    listeners.delete(notify)
    window.removeEventListener('storage', fromOtherTab)
  }
}

export function useIncludeLosses(): boolean {
  return useSyncExternalStore(subscribe, readIncludeLosses, () => false)
}

export interface LossFigures {
  usd: number
  brokenUsd: number
  lostUsd: number
  unsortedUsd: number
  qty: number
  brokenQty: number
  lostQty: number
  unsortedQty: number
  /** Removed rows without a recorded cost: not in the money. */
  unvalued: number
  /** Broken goods a customer brought back, thrown away: profit already carries their cost, so they are in no group and never in the sum. */
  returnedUsd: number
  returnedQty: number
  /** Rows of returned goods nobody put a cost on. */
  returnedUnvalued: number
}

const amount = (value: unknown): number => Number(value) || 0

/** null when the server sent no loss figures: not allowed, or not known for this range. Never a made-up 0. An older server sends the sum alone: not sorted. */
export function lossFiguresOf(totals: unknown): LossFigures | null {
  const row = totals as Row | null | undefined
  if (typeof row?.removal_loss_usd !== 'number') return null
  const usd = row.removal_loss_usd, qty = amount(row.removal_loss_qty)
  const sorted = typeof row.removal_loss_broken_usd === 'number'
  return {
    usd, qty,
    brokenUsd: amount(row.removal_loss_broken_usd), lostUsd: amount(row.removal_loss_lost_usd), unsortedUsd: sorted ? amount(row.removal_loss_unsorted_usd) : usd,
    brokenQty: amount(row.removal_loss_broken_qty), lostQty: amount(row.removal_loss_lost_qty), unsortedQty: sorted ? amount(row.removal_loss_unsorted_qty) : qty,
    unvalued: unitsWithoutCost(row),
    returnedUsd: amount(row.removal_loss_returned_usd), returnedQty: amount(row.removal_loss_returned_qty), returnedUnvalued: amount(row.removal_loss_returned_unvalued_rows),
  }
}

export function lossLabels(tr: Translate) {
  return {
    include: tr('include_losses', 'Include losses', 'រួមខាតបង់'),
    broken: tr('loss_broken', 'Broken', 'ខូច'),
    lost: tr('loss_lost', 'Lost', 'បាត់'),
    unsorted: tr('loss_unsorted', 'Loss, not sorted', 'ខាតបង់ មិនទាន់ចាត់ប្រភេទ'),
    returned: tr('loss_returned', 'Broken goods from returns, already counted in profit', 'ទំនិញខូចពីការប្រគល់មកវិញ គិតក្នុងចំណេញរួចហើយ'),
    losses: tr('rpt_removal_loss', 'Losses (stock removed)', 'ខាតបង់ (ស្តុកដកចេញ)'),
    revenue: tr('rpt_revenue_after_losses', 'Revenue incl. losses', 'ចំណូលរួមខាតបង់'),
    profit: tr('rpt_profit_after_losses', 'Profit incl. losses', 'ចំណេញរួមខាតបង់'),
  }
}

/** Broken and Lost always; "not sorted" only while an old removal still waits for its group. */
export function lossGroupRows(losses: LossFigures, tr: Translate): Array<{ key: string; label: string; usd: number; qty: number }> {
  const label = lossLabels(tr)
  return [
    { key: 'broken', label: label.broken, usd: losses.brokenUsd, qty: losses.brokenQty },
    { key: 'lost', label: label.lost, usd: losses.lostUsd, qty: losses.lostQty },
    ...(losses.unsortedUsd || losses.unsortedQty ? [{ key: 'unsorted', label: label.unsorted, usd: losses.unsortedUsd, qty: losses.unsortedQty }] : []),
  ]
}

/** The Losses card of Dashboard and Sales. */
export function lossCard(losses: LossFigures, incl: { revenueUsd: number; profitUsd: number }, tr: Translate, fmtUsd: (value: number) => string) {
  const label = lossLabels(tr), groups = lossGroupRows(losses, tr)
  const units = (qty: number) => (qty === 1 ? tr('loss_units_one', '1 pc', '1 ឯកតា') : tr('loss_units', '{count} pcs', '{count} ឯកតា')).replace('{count}', String(qty))
  // Goods from returns: the server counts their rows without a cost, not their units. Only a single unit is certain; of more, no number is made up.
  const returnedNote = !losses.returnedUnvalued ? '' : `, ${losses.returnedQty === 1 && !losses.returnedUsd ? withoutCostText(1, tr) : tr('loss_part_without_cost', 'part without a cost', 'ខ្លះគ្មានថ្លៃដើម')}`
  return {
    label: label.losses,
    value: fmtUsd(losses.usd),
    hint: tr('loss_card_hint', 'Stock that was removed, at its cost. Broken goods from returns are not in this sum, because profit already counts them.', 'ស្តុកដែលដកចេញ គិតតាមថ្លៃដើម។ ទំនិញខូចពីការប្រគល់មកវិញមិនរាប់ក្នុងចំនួននេះទេ ព្រោះគិតក្នុងចំណេញរួចហើយ។'),
    sub: groups.map((group) => `${group.label} ${fmtUsd(group.usd)}`).join(' | '),
    details: [
      ...groups.map((group) => ({ label: group.label, value: `${fmtUsd(group.usd)} · ${units(group.qty)}` })),
      { label: label.losses, value: `${fmtUsd(losses.usd)} · ${units(losses.qty)}${losses.unvalued ? `, ${withoutCostText(losses.unvalued, tr)}` : ''}` },
      ...(losses.returnedUsd || losses.returnedQty ? [{ label: label.returned, value: `${fmtUsd(losses.returnedUsd)} · ${units(losses.returnedQty)}${returnedNote}` }] : []),
      { label: label.revenue, value: fmtUsd(incl.revenueUsd) },
      { label: label.profit, value: fmtUsd(incl.profitUsd) },
    ],
  }
}

export interface LossChartFields {
  shown_revenue_usd?: number
  shown_profit_usd?: number
  removal_loss_usd?: number
  removal_loss_broken_usd?: number
  removal_loss_lost_usd?: number
  removal_loss_unsorted_usd?: number
  removal_loss_returned_usd?: number
}

const EMPTY_PERIOD = { count: 0, tx_count: 0, revenue_usd: 0, gross_sales_usd: 0, refund_usd: 0, cost_usd: 0, profit_usd: 0 }

/**
 * The rows of the graph with their losses. A period with a removal and no sale gets a row of its own; every other row keeps its figures.
 * shown_revenue_usd and shown_profit_usd are what the lines draw: as sold, or with the losses of that period taken off.
 */
export function chartRowsWithLosses<T extends { period?: string }>(rows: T[], periods: unknown, include: boolean): Array<T & LossChartFields> {
  const list = Array.isArray(periods) ? (periods as Row[]).filter((row) => row && typeof row.period === 'string') : null
  if (!list) return rows
  const losses = new Map(list.map((row) => [row.period as string, lossFiguresOf(row)]))
  const known = new Set(rows.map((row) => row.period))
  const alone = [...losses.keys()].filter((period) => !known.has(period)).map((period) => ({ ...EMPTY_PERIOD, period, date: period }) as unknown as T)
  return [...rows, ...alone].sort((a, b) => String(a.period ?? '').localeCompare(String(b.period ?? ''))).map((row) => {
    const loss = losses.get(String(row.period ?? '')) ?? null
    const taken = include ? loss?.usd ?? 0 : 0
    const { revenue_usd: revenue, profit_usd: profit } = row as Row
    return {
      ...row,
      removal_loss_usd: loss?.usd ?? 0,
      removal_loss_broken_usd: loss?.brokenUsd ?? 0,
      removal_loss_lost_usd: loss?.lostUsd ?? 0,
      removal_loss_unsorted_usd: loss?.unsortedUsd ?? 0,
      removal_loss_returned_usd: loss?.returnedUsd ?? 0,
      shown_revenue_usd: amount(revenue) - taken,
      ...(typeof profit === 'number' ? { shown_profit_usd: profit - taken } : {}),
    }
  })
}

/** The revenue line of the revenue graph. Rows without losses (an older server) draw revenue as sold, and say so. */
export function revenueChartLine(rows: LossChartFields[], include: boolean, label: string, tr: Translate): LossChartLine {
  const taken = include && rows.some((row) => typeof row.shown_revenue_usd === 'number')
  return { key: taken ? 'shown_revenue_usd' : 'revenue_usd', color: '#2563eb', label: taken ? lossLabels(tr).revenue : label, ...(taken ? { short: label } : {}) }
}

/** `parts`: figures of a point that are said in its hint only, never drawn. */
/** `short`: the name a phone's legend has room for, where the switch above already says the rest. */
export interface LossChartLine { key: string; color: string; label: string; short?: string; dash?: string; parts?: Array<{ key: string; label: string }> }

/** The one line of losses, drawn in both money graphs with the switch off or on: the sum of the Losses card, its groups in the hint of a point. */
function lossLines(rows: LossChartFields[], tr: Translate): LossChartLine[] {
  if (!rows.some((row) => typeof row.removal_loss_usd === 'number')) return []
  const label = lossLabels(tr)
  return [{ key: 'removal_loss_usd', color: '#dc2626', label: label.losses, dash: '6 4', parts: [
    { key: 'removal_loss_broken_usd', label: label.broken },
    { key: 'removal_loss_lost_usd', label: label.lost },
    ...(rows.some((row) => row.removal_loss_unsorted_usd) ? [{ key: 'removal_loss_unsorted_usd', label: label.unsorted }] : []),
  ] }]
}

/** The lines of the revenue graph, for the screen, its legend and the export. */
export function revenueChartLines(
  rows: LossChartFields[], include: boolean, labels: { gross: string; refunds: string; net: string }, tr: Translate,
): LossChartLine[] {
  return [
    { key: 'gross_sales_usd', color: '#0891b2', label: labels.gross },
    { key: 'refund_usd', color: '#f97316', label: labels.refunds },
    revenueChartLine(rows, include, labels.net, tr),
    ...lossLines(rows, tr),
  ]
}

/** The lines of the profit graph, for the screen, its legend and the export. */
export function profitChartLines(
  rows: LossChartFields[], include: boolean, labels: { revenue: string; cogs: string; profit: string }, tr: Translate,
): LossChartLine[] {
  const seesLosses = rows.some((row) => typeof row.removal_loss_usd === 'number'), label = lossLabels(tr), taken = seesLosses && include
  return [
    { key: seesLosses ? 'shown_revenue_usd' : 'revenue_usd', color: '#2563eb', label: taken ? label.revenue : labels.revenue, ...(taken ? { short: labels.revenue } : {}) },
    { key: 'cost_usd', color: '#64748b', label: labels.cogs },
    { key: seesLosses ? 'shown_profit_usd' : 'profit_usd', color: '#16a34a', label: taken ? label.profit : labels.profit, ...(taken ? { short: labels.profit } : {}) },
    ...lossLines(rows, tr),
  ]
}
