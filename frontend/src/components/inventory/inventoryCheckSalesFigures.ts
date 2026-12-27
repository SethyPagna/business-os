// Sales figures for the products of ONE page of the Inventory list: when to ask, what to ask, and what a cell may show.
// Pure and React-free for tests/inventoryCheckSalesFigures.test.ts. The answer's shape is fixed by GET /api/inventory-checks/sales-figures.
import type { SalesColumn, SalesColumnKey, SalesDays } from './config/inventoryCheckSalesColumns.ts'

export const SALES_IDS_MAX = 100
/** A visible page that comes back after this long asks again. */
export const SALES_STALE_MS = 5 * 60 * 1000
export const NO_FIGURE = '—'

export type SalesFigure = {
  id: number
  qty_sold?: number
  revenue_usd?: number
  revenue_khr?: number
  cogs_usd?: number
  cogs_khr?: number
  cogs_unknown_lines?: number
  profit_usd?: number
}

/** `branchId` for one chosen branch, `branchIds` (ascending) for several: the figures are then their sums. */
export type SalesFiguresAnswer = { branchId?: number; branchIds?: number[]; days: number; from: string; to: string; items: SalesFigure[] }

export type SalesFiguresAsk = { branchId: string; days: SalesDays; ids: number[]; key: string }

/** The product ids to ask for: whole positive integers, no repeats, page order, at most SALES_IDS_MAX. */
export function salesIdsOf(products: ReadonlyArray<{ id: unknown; is_group?: boolean }>): number[] {
  const seen = new Set<number>()
  for (const product of products) {
    const id = Number(product.id)
    if (product.is_group || !Number.isInteger(id) || id <= 0 || seen.has(id)) continue
    seen.add(id)
    if (seen.size >= SALES_IDS_MAX) break
  }
  return [...seen]
}

/** What to ask, or null when nothing may be asked: no sales column shown, no branch, or no product on the page. */
export function salesFiguresAsk(input: { shown: readonly SalesColumn[]; branchId: string; days: SalesDays; ids: readonly number[] }): SalesFiguresAsk | null {
  if (!input.shown.length || !input.branchId || !input.ids.length) return null
  const ids = input.ids.slice(0, SALES_IDS_MAX)
  return { branchId: input.branchId, days: input.days, ids, key: JSON.stringify([input.branchId, input.days, [...ids].sort((a, b) => a - b)]) }
}

export function salesFiguresQuery(ask: SalesFiguresAsk): { branchId: string; days: number; ids: string } {
  return { branchId: ask.branchId, days: ask.days, ids: ask.ids.join(',') }
}

/** An answer may be kept only while the question it answered is still the one on screen. */
export const isCurrentAnswer = (askedKey: string, currentKey: string | null): boolean => currentKey !== null && askedKey === currentKey

/** Whether figures already held for this question may be used without asking again. */
export function salesFiguresFresh(held: { key: string; at: number } | null, currentKey: string, now: number): boolean {
  return !!held && held.key === currentKey && now - held.at < SALES_STALE_MS
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

export function indexSalesFigures(answer: unknown): Record<string, SalesFigure> | null {
  const items = (answer as { items?: unknown } | null)?.items
  if (!Array.isArray(items)) return null
  const byId: Record<string, SalesFigure> = {}
  for (const item of items) if (item && typeof item === 'object' && finite((item as SalesFigure).id)) byId[String((item as SalesFigure).id)] = item as SalesFigure
  return byId
}

export function formatSoldQty(value: number): string {
  return String(Math.round(value * 1000) / 1000)
}

/**
 * The text of one cell. Anything not loaded, failed, missing or not a number is a dash: never 0, 0.00 or $0.00.
 * `figure` is undefined while the figures of this page are not the loaded ones.
 */
export function salesCellText(figure: SalesFigure | undefined, key: SalesColumnKey, money: (usd: unknown, khr?: unknown) => string): string {
  if (!figure) return NO_FIGURE
  switch (key) {
    case 'netSold': return finite(figure.qty_sold) ? formatSoldQty(figure.qty_sold) : NO_FIGURE
    case 'revenue': return finite(figure.revenue_usd) ? money(figure.revenue_usd, finite(figure.revenue_khr) ? figure.revenue_khr : undefined) : NO_FIGURE
    case 'cogs': return !costIncomplete(figure) && finite(figure.cogs_usd) ? money(figure.cogs_usd, finite(figure.cogs_khr) ? figure.cogs_khr : undefined) : NO_FIGURE
    case 'profit': return !costIncomplete(figure) && finite(figure.profit_usd) ? money(figure.profit_usd) : NO_FIGURE
  }
}

/** The cost of some sold lines is unknown, so this row's COGS and profit would be partial: those two cells are a dash. */
const costIncomplete = (figure: SalesFigure | undefined): boolean => finite(figure?.cogs_unknown_lines) && (figure?.cogs_unknown_lines as number) > 0
