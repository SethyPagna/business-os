import type { D1Compat } from './db'
import { businessToday } from './businessDateWindow'
import { InventoryCheckQueryError } from './inventoryCheckAccess'
import { stockVisibleProductSql } from './productStockGuard'

// The periods the Inventory page offers for its optional sales columns. A period is the last N business days, today included.
export const SALES_FIGURE_PERIOD_DAYS: readonly number[] = [30, 90, 365]

const COST_KEYS = ['cogs_usd', 'cogs_khr', 'cogs_unknown_lines', 'profit_usd'] as const
const FIGURE_KEYS = ['qty_sold', 'revenue_usd', 'revenue_khr'] as const

export type SalesFiguresRequest = { branchId: number; days: number; ids: number[] }
export type SalesFigureItem = { id: number } & Partial<Record<typeof FIGURE_KEYS[number] | typeof COST_KEYS[number], number>>

const invalid = (parameter: string): never => { throw new InventoryCheckQueryError(400, 'inventory_check_invalid_query', parameter) }
const wholeNumber = (word: string): number | null => /^\d+$/.test(word) && Number.isSafeInteger(Number(word)) && Number(word) > 0 ? Number(word) : null

/** branchId, days and ids only, each in one spelling; a bad value names its parameter and nothing else. */
export function parseSalesFiguresQuery(query: Record<string, string>, maxIds: number): SalesFiguresRequest {
  for (const key of Object.keys(query)) if (key !== 'branchId' && key !== 'days' && key !== 'ids') invalid(key)
  const branchId = wholeNumber(query.branchId ?? '') ?? invalid('branchId')
  const days = wholeNumber(query.days ?? '') ?? invalid('days')
  if (!SALES_FIGURE_PERIOD_DAYS.includes(days)) invalid('days')
  const words = (query.ids ?? '').split(',')
  if (words.length > maxIds) invalid('ids')
  const ids: number[] = []
  for (const word of words) {
    const id = wholeNumber(word) ?? invalid('ids')
    if (!ids.includes(id)) ids.push(id)
  }
  return { branchId, days, ids }
}

/** The business-day window of a period: `to` is today, `from` is days - 1 earlier. */
export function salesFiguresWindow(days: number, nowMs: number = Date.now()): { from: string; to: string } {
  const to = businessToday(nowMs)
  const from = new Date(Date.parse(`${to}T00:00:00Z`) - (days - 1) * 86_400_000).toISOString().slice(0, 10)
  return { from, to }
}

/** Figures of the requested products the list may show, in request order, from the one ledger read of attachInventoryProductMetrics. Cost keys leave the answer unless `withCost`. */
export async function readSalesFigures(db: D1Compat, request: SalesFiguresRequest, withCost: boolean, nowMs?: number): Promise<{ branchId: number; days: number; from: string; to: string; items: SalesFigureItem[] }> {
  const { branchId, days, ids } = request
  const { from, to } = salesFiguresWindow(days, nowMs)
  const { attachInventoryProductMetrics } = await import('../routes/inventory')
  const seen = await db.prepare(`SELECT p.id FROM products p WHERE p.id IN (SELECT CAST(value AS INTEGER) FROM json_each(@ids)) AND ${stockVisibleProductSql('p', false)}`).all<{ id: number }>({ ids: JSON.stringify(ids) })
  const visible = new Set((seen || []).map((row) => Number(row.id)))
  const rows: Array<Record<string, unknown>> = ids.filter((id) => visible.has(id)).map((id) => ({ id }))
  await attachInventoryProductMetrics(db, rows, { branchId: String(branchId), startDate: from, endDate: to }, true)
  const keys = withCost ? [...FIGURE_KEYS, ...COST_KEYS] : FIGURE_KEYS
  const items = rows.map((row) => ({ id: Number(row.id), ...Object.fromEntries(keys.map((key) => [key, Number(row[key])])) }) as SalesFigureItem)
  return { branchId, days, from, to, items }
}
