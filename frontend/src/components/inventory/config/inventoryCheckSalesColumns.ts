// The optional sales columns of the Inventory page's products list (owner, 3 and 4 Dec 2026: off by default,
// the user adds them). Only these four are optional; the list's own cells are not modelled here.
// Pure and React-free for tests/inventoryCheckSalesFigures.test.ts.
import type { ChooserColumn } from '../../shared/ColumnChooser.tsx'
import { COLUMN_STORAGE_PREFIX, type TableColumnDef } from '../../shared/columnPreferences.ts'

export type SalesColumnKey = 'netSold' | 'revenue' | 'cogs' | 'profit'
export type SalesDays = 30 | 90 | 365

export const SALES_DAYS: readonly SalesDays[] = [30, 90, 365]
export const DEFAULT_SALES_DAYS: SalesDays = 30

/** `label` is the language-pack key; `fallback` is the English text when the pack lacks it. */
export interface SalesColumn extends TableColumnDef {
  key: SalesColumnKey
  fallback: string
  /** Only a viewer who may see cost is offered the column. */
  requiresCost?: boolean
}

export const SALES_COLUMNS: readonly SalesColumn[] = [
  { key: 'netSold', label: 'inventory_check_col_net_sold', fallback: 'Net sold', defaultVisible: false },
  { key: 'revenue', label: 'revenue', fallback: 'Revenue', defaultVisible: false },
  { key: 'cogs', label: 'cogs', fallback: 'COGS', defaultVisible: false, requiresCost: true },
  { key: 'profit', label: 'inventory_check_col_profit', fallback: 'Profit', defaultVisible: false, requiresCost: true },
]

export function salesColumnsFor(options: { canViewCosts: boolean }): SalesColumn[] {
  return SALES_COLUMNS.filter(column => options.canViewCosts || !column.requiresCost)
}

/** Per user and per device, under a key of its own (never the old Inventory screen's). */
export function salesColumnsSurfaceKey(userId: unknown): string {
  const id = userId === null || userId === undefined || userId === '' ? 'anon' : String(userId)
  return `inventory_check.v1.u${id}`
}

export const salesColumnsStorageKey = (userId: unknown) => COLUMN_STORAGE_PREFIX + salesColumnsSurfaceKey(userId)
export const salesDaysStorageKey = (userId: unknown) => `${salesColumnsStorageKey(userId)}.days`

export function parseSalesDays(raw: unknown): SalesDays {
  const value = Number(raw)
  return (SALES_DAYS as readonly number[]).includes(value) ? value as SalesDays : DEFAULT_SALES_DAYS
}

export function readSalesDays(userId: unknown): SalesDays {
  try { return parseSalesDays(localStorage.getItem(salesDaysStorageKey(userId))) } catch { return DEFAULT_SALES_DAYS }
}

export function writeSalesDays(userId: unknown, days: SalesDays): void {
  try { localStorage.setItem(salesDaysStorageKey(userId), String(days)) } catch { /* storage blocked: the choice lasts until the page closes */ }
}

/** The ordered columns that are on AND allowed: a saved cost key under a viewer without cost is dropped. */
export function shownSalesColumns(allowed: readonly SalesColumn[], isVisible: (key: string) => boolean): SalesColumn[] {
  return allowed.filter(column => isVisible(column.key))
}

export function salesChooserColumns(allowed: readonly SalesColumn[], t: (key: string) => string): ChooserColumn[] {
  return allowed.map(column => ({ key: column.key, label: t(column.label) !== column.label && t(column.label) ? t(column.label) : column.fallback, defaultVisible: false }))
}
