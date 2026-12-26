// Dragged column widths (owner, 26 Dec 2026), in rem, per table and person on this device. Only a column that was dragged is stored, so a
// table looks as designed until the first drag. Pure: tests/columnWidths.test.ts runs it.
export const MIN_WIDTH_REM = 3.5
export const MAX_WIDTH_REM = 40
export const WIDTH_STEP_PX = 8
const REM_PX = 16

export type ColumnWidths = Record<string, number>
export type ResizeEdge = 'left' | 'right'

export function widthsStorageKey(table: string, userId: unknown): string {
  const id = userId === null || userId === undefined || userId === '' ? 'anon' : String(userId)
  return `bos_table_widths_${table}.v1.u${id}`
}

export const clampWidth = (rem: number): number => Math.min(MAX_WIDTH_REM, Math.max(MIN_WIDTH_REM, rem))

export function parseStoredWidths(raw: string | null): ColumnWidths {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).flatMap(([key, rem]) => Number.isFinite(rem) ? [[key, clampWidth(rem as number)]] : []))
  } catch {
    return {}
  }
}

/** The new width when a column's edge moves `dx` pixels: a right edge widens to the right, a left edge widens to the left. */
export function widthAfterMove(startRem: number, dx: number, edge: ResizeEdge): number {
  return clampWidth(startRem + (edge === 'right' ? dx : -dx) / REM_PX)
}
