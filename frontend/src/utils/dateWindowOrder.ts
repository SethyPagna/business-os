// A promotion or discount cannot end before it starts; the same day is allowed.
// Mirrors the Worker's check in cloudflare/src/lib/productDiscountGate.ts;
// test-date-window-order-pure.cjs runs both on the same cases.
export const DATE_WINDOW_REVERSED_CODE = 'date_window_reversed'
export const DATE_WINDOW_REVERSED_MESSAGE = 'The end date is before the start date.'

function readBound(value: unknown): { day: string; instant: number | null } | null {
  const text = typeof value === 'string' ? value.trim() : ''
  const iso = /^(\d{4})-(\d{2})-(\d{2})([T ]\d.*)?$/.exec(text)
  if (iso && iso[4]) {
    const instant = Date.parse(text.replace(' ', 'T'))
    return Number.isNaN(instant) ? null : { day: text.slice(0, 10), instant }
  }
  const typed = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text)
  const day = iso ? text : typed ? `${typed[3]}-${typed[2].padStart(2, '0')}-${typed[1].padStart(2, '0')}` : null
  return day ? { day, instant: null } : null
}

/** False when either side is blank or unreadable: that is refused elsewhere. */
export function dateWindowReversed(start: unknown, end: unknown): boolean {
  const from = readBound(start)
  const to = readBound(end)
  if (!from || !to) return false
  if (from.instant != null && to.instant != null) return to.instant < from.instant
  return to.day < from.day
}
