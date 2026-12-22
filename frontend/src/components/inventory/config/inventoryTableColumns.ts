// The Inventory product list's data columns (owner, 3 Dec 2026: the sales figures are not shown and
// not requested by default; the user adds them as columns). The Product column is pinned and is not
// listed here. The sales-figure columns decide whether the list asks the Worker for them at all:
// salesFiguresWanted() is the only place that rule lives. Pure and React-free for tests/inventoryTableColumns.test.ts.
import type { ChooserColumn } from '../../shared/ColumnChooser.tsx'
import { COLUMN_STORAGE_PREFIX, type TableColumnDef } from '../../shared/columnPreferences.ts'

export type InventoryColumnKey =
  | 'barcode' | 'quantity' | 'branches' | 'cost' | 'price' | 'stockValue'
  | 'netSold' | 'revenue' | 'cogs' | 'profit' | 'storeDiscount' | 'membershipDiscount'

// `label` is the LANGUAGE-PACK KEY; `fallback` is the English text when the pack lacks it.
export interface InventoryColumn extends TableColumnDef {
  key: InventoryColumnKey
  fallback: string
  widthRem: number
  align: 'left' | 'right'
  /** Only users who may see acquisition costs get the column at all. */
  requiresCost?: boolean
  /** The Worker sends this column's figures only for salesFigures=1. */
  salesFigure?: boolean
  tone?: 'red' | 'green' | 'blue'
}

export const INVENTORY_COLUMNS: readonly InventoryColumn[] = [
  { key: 'barcode', label: 'barcode', fallback: 'Barcode', widthRem: 7, align: 'left' },
  { key: 'quantity', label: 'quantity', fallback: 'Quantity', widthRem: 4.5, align: 'right' },
  { key: 'branches', label: 'branches', fallback: 'Branches', widthRem: 7, align: 'left' },
  { key: 'cost', label: 'cost', fallback: 'Cost', widthRem: 5, align: 'right', requiresCost: true, tone: 'red' },
  { key: 'price', label: 'price', fallback: 'Price', widthRem: 5, align: 'right', tone: 'green' },
  { key: 'stockValue', label: 'stock_val', fallback: 'Stock value', widthRem: 5.5, align: 'right', requiresCost: true },
  { key: 'netSold', label: 'net_sold', fallback: 'Net sold', widthRem: 4.5, align: 'right', salesFigure: true, defaultVisible: false },
  { key: 'revenue', label: 'revenue', fallback: 'Revenue', widthRem: 5.5, align: 'right', salesFigure: true, defaultVisible: false },
  { key: 'cogs', label: 'cogs', fallback: 'COGS', widthRem: 5.5, align: 'right', requiresCost: true, salesFigure: true, defaultVisible: false },
  { key: 'profit', label: 'profit', fallback: 'Profit', widthRem: 5.5, align: 'right', requiresCost: true, salesFigure: true, defaultVisible: false, tone: 'blue' },
  { key: 'storeDiscount', label: 'stats_store_discount', fallback: 'Store discount', widthRem: 6, align: 'right', salesFigure: true, defaultVisible: false },
  { key: 'membershipDiscount', label: 'stats_member_discount', fallback: 'Member discount', widthRem: 6, align: 'right', salesFigure: true, defaultVisible: false },
]

const PRODUCT_COLUMN_MIN_REM = 14

/** What this user may be offered. Cost-type columns do not exist for a user without cost access, even from a saved choice. */
export function inventoryColumnsFor(options: { canViewCosts: boolean }): InventoryColumn[] {
  return INVENTORY_COLUMNS.filter((column) => options.canViewCosts || !column.requiresCost)
}

/** The columns shown before the user chooses anything. */
export function defaultInventoryColumns(options: { canViewCosts: boolean }): InventoryColumn[] {
  return inventoryColumnsFor(options).filter((column) => column.defaultVisible !== false)
}

/** Per-user AND per-device (localStorage), so one person's choice never reaches another sign-in. */
export function inventoryColumnsSurfaceKey(userId: unknown): string {
  const id = userId === null || userId === undefined || userId === '' ? 'anon' : String(userId)
  return `inventory.v1.u${id}`
}

export function inventoryColumnsStorageKey(userId: unknown): string {
  return COLUMN_STORAGE_PREFIX + inventoryColumnsSurfaceKey(userId)
}

export function visibleInventoryColumns(columns: readonly InventoryColumn[], isVisible: (key: string) => boolean): InventoryColumn[] {
  return columns.filter((column) => isVisible(column.key))
}

/** True while at least one shown column needs a sales figure: the only reason the list sends salesFigures=1. */
export function salesFiguresWanted(visible: readonly InventoryColumn[]): boolean {
  return visible.some((column) => column.salesFigure === true)
}

/** The query parameter itself: the literal 1, or nothing at all. */
export function salesFiguresParam(on: boolean): { salesFigures?: 1 } {
  return on ? { salesFigures: 1 } : {}
}

export interface SalesFiguresState { base: string; on: boolean }

/**
 * Whether the page is read with sales figures. Switching a figure column on turns it on; switching the last one off keeps
 * the page already read (no re-read, rows not swapped); any other change to what the page reads starts from what is shown.
 */
export function nextSalesFiguresState(previous: SalesFiguresState, base: string, shown: boolean): SalesFiguresState {
  if (previous.base !== base) return { base, on: shown }
  return shown && !previous.on ? { base, on: true } : previous
}

export function inventoryTableMinWidthRem(visible: readonly InventoryColumn[]): number {
  return PRODUCT_COLUMN_MIN_REM + visible.reduce((sum, column) => sum + column.widthRem, 0)
}

/** Chooser entries: Product is listed but cannot be switched off. */
export function inventoryChooserColumns(columns: readonly InventoryColumn[], t: (key: string) => string | undefined): ChooserColumn[] {
  return [
    { key: 'product', label: t('product') || 'Product', required: true },
    ...columns.map((column) => ({ key: column.key, label: t(column.label) || column.fallback })),
  ]
}
