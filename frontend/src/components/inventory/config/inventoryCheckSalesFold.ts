// When the Inventory list is wide enough for the four optional sales columns to be fixed columns, and when they must fold under the
// product name instead (owner, 4 Dec 2026: the name always keeps a readable width). Pure and React-free for
// tests/inventoryCheckSalesFold.test.ts; the widths below are the `lg:w-*` classes of InventoryCheckListRows.tsx (a test keeps them equal).

/** The narrowest the product name may get while sales columns are fixed columns. */
export const NAME_MIN_REM = 12

export const FIELD_WIDTH_REM: Readonly<Record<string, number>> = { before: 4, now: 6, counted: 4, count: 6.5, last: 10 }
export const SALES_WIDTH_REM: Readonly<Record<string, number>> = { netSold: 5, revenue: 6, cogs: 6, profit: 6 }

const IMAGE_REM = 2.5
const PICK_REM = 2.5
const GAP_REM = 0.5
/** Left border 2px, left padding 0.5rem, right padding 0.25rem. */
const EDGE_REM = 0.875
/** The extra right padding of `lg:pr-12` over the usual 0.25rem. */
const SLOT_REM = 2.75

export interface FoldInput {
  /** The list's own fields that are drawn (before, now, counted, count, last). */
  fields: readonly string[]
  /** The sales columns that are on. */
  sales: readonly string[]
  /** Issue mode puts a tick before the image. */
  picks: boolean
  /** From 1280px the Last checked column is drawn; below it only a phone-style line is. */
  lastShown: boolean
  /** The header's Columns button keeps room at the right of every row. */
  slot?: boolean
}

/** The row width, in rem, that fixed sales columns need so that the name still gets NAME_MIN_REM. */
export function fixedColumnsNeedRem(input: FoldInput): number {
  const cells = [
    ...input.fields.filter(field => field !== 'last' || input.lastShown).map(field => FIELD_WIDTH_REM[field] ?? 0),
    ...input.sales.map(key => SALES_WIDTH_REM[key] ?? 0),
  ]
  const items = cells.length + 2 + (input.picks ? 1 : 0)
  return EDGE_REM + (input.slot ? SLOT_REM : 0) + (input.picks ? PICK_REM : 0) + IMAGE_REM + NAME_MIN_REM + cells.reduce((sum, width) => sum + width, 0) + (items - 1) * GAP_REM
}

/** true: the sales cells go under the name. Under 1024px the row already folds all its facts, so nothing changes there. */
export function salesFolds(input: FoldInput & { widthPx: number; remPx: number; sheetWidth: boolean }): boolean {
  if (!input.sheetWidth || input.sales.length === 0 || !(input.widthPx > 0) || !(input.remPx > 0)) return false
  return input.widthPx / input.remPx < fixedColumnsNeedRem(input)
}
