// Which received dates are in view (owner, 27 Dec 2026): the latest three that hold stock; the dates with no stock
// behind one row. When none holds stock, the latest three are in view and the rest behind that row.
export const DATES_IN_VIEW = 3

export type ReceivedDatesView<T> = {
  /** Dates holding stock that are in view, in the order given (newest first). */
  stock: T[]
  /** Dates holding stock left out: what "Show N more" says. */
  moreCount: number
  /** True when "Show less" has something to fold. */
  canShowLess: boolean
  /** Dates with no stock that are in view. */
  empty: T[]
  /** The number on the "No stock (N)" row; 0 means there is no such row. */
  emptyCount: number
}

export function splitReceivedDates<T>(lots: readonly T[], { quantityOf, isEditing = () => false, showMore, showEmpty }: {
  quantityOf: (lot: T) => unknown
  /** A date being edited stays in view. */
  isEditing?: (lot: T) => boolean
  showMore: boolean
  showEmpty: boolean
}): ReceivedDatesView<T> {
  const held = lots.filter((lot) => Number(quantityOf(lot)) > 0)
  const none = lots.filter((lot) => !(Number(quantityOf(lot)) > 0))
  const stock = held.filter((lot, index) => showMore || index < DATES_IN_VIEW || isEditing(lot))
  // Only when nothing holds stock do the latest dates without it stand in view.
  const standing = held.length ? 0 : DATES_IN_VIEW
  const behind = none.filter((lot, index) => index >= standing && !isEditing(lot))
  const empty = showEmpty ? none : none.filter((lot, index) => index < standing || isEditing(lot))
  return {
    stock,
    moreCount: held.length - stock.length,
    canShowLess: showMore && held.length > DATES_IN_VIEW,
    empty,
    emptyCount: behind.length,
  }
}
