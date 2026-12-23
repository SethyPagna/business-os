// Business-time -> UTC bound shared by the Reports model and the API
// transports (fees, returns). It lives in this dependency-free leaf, pinned to
// the always-loaded 'shared-formatters' chunk (build/chunkBoundaries.ts),
// because importing it from reportModel.ts made Rollup hoist the whole
// Reports model plus financialPrecision into the 'returns-read-api' manual
// chunk -- and the storefront's boot path then fetched that chunk for this one
// function (perf-budget.spec.ts "requests before the storefront paints").

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const BUSINESS_UTC_OFFSET_HOURS = 7

// Promotion and discount windows (the Worker twin is lib/businessDateWindow.ts). A date-only bound is a
// whole day of the business calendar: a start begins at 00:00 and an end lasts until that day is over;
// a bound that carries a time keeps its meaning. Sales captured before this rule hold date-only text
// that meant UTC midnight, so the captured-pool evaluator reads them through legacyWindowBound.
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const BUSINESS_OFFSET = `+${String(BUSINESS_UTC_OFFSET_HOURS).padStart(2, '0')}:00`

export function explicitWindowBound(value: unknown, end: boolean): string | null {
  const text = String(value ?? '').trim()
  if (!text) return null
  return DATE_ONLY.test(text) ? `${text}T${end ? '23:59:59.999' : '00:00:00'}${BUSINESS_OFFSET}` : text
}

export function legacyWindowBound<T>(value: T): T | string {
  const text = typeof value === 'string' ? value.trim() : ''
  return DATE_ONLY.test(text) ? `${text}T00:00:00Z` : value
}

export function windowOpen(startsAt: unknown, endsAt: unknown, nowMs: number): boolean {
  const starts = explicitWindowBound(startsAt, false)
  const ends = explicitWindowBound(endsAt, true)
  if (starts) {
    const t = new Date(starts).getTime()
    if (!Number.isNaN(t) && t > nowMs) return false
  }
  if (ends) {
    const t = new Date(ends).getTime()
    if (!Number.isNaN(t) && t < nowMs) return false
  }
  return true
}

/** The business calendar day (YYYY-MM-DD) of a stored bound, for a date input. */
export function businessDayOfBound(value: unknown): string {
  const text = String(value ?? '').trim()
  if (!text || DATE_ONLY.test(text)) return text
  const at = Date.parse(text)
  return Number.isNaN(at) ? text.slice(0, 10) : new Date(at + BUSINESS_UTC_OFFSET_HOURS * 3_600_000).toISOString().slice(0, 10)
}

/** The UTC instant of a plain date as a window bound, or null when blank. */
export function businessDayBoundIso(day: unknown, end: boolean): string | null {
  const bound = explicitWindowBound(day, end)
  return bound ? new Date(bound).toISOString() : null
}

/**
 * Convert one Cambodia wall-clock minute to the canonical UTC timestamp shape
 * accepted by SalesFilters.createdFrom/createdTo. The conversion is fixed at
 * UTC+07 and never depends on the browser/device timezone.
 */
export function reportUtcBound(date: string, time: string, plusMinutes = 0): string | null {
  const dateMatch = DATE_RE.exec(date)
  const endOfDay = time === '24:00' && plusMinutes === 1
  const timeMatch = CLOCK_RE.exec(endOfDay ? '00:00' : time)
  if (!dateMatch || !timeMatch || !Number.isInteger(plusMinutes)) return null
  const year = Number(dateMatch[1])
  const month = Number(dateMatch[2])
  const day = Number(dateMatch[3])
  const hour = endOfDay ? 24 : Number(timeMatch[1])
  const minute = Number(timeMatch[2])
  const dateProbe = new Date(Date.UTC(year, month - 1, day))
  if (dateProbe.getUTCFullYear() !== year || dateProbe.getUTCMonth() !== month - 1 || dateProbe.getUTCDate() !== day) return null
  const utc = new Date(Date.UTC(year, month - 1, day, hour - BUSINESS_UTC_OFFSET_HOURS, minute + (endOfDay ? 0 : plusMinutes), 0))
  return utc.toISOString().slice(0, 19).replace('T', ' ')
}
