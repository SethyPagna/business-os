// Cambodia is the app's single fixed business timezone: Asia/Phnom_Penh,
// UTC+07:00, no DST (see receiptNumber.ts's BUSINESS_UTC_OFFSET_MS and the
// project date conventions). Sale/return/movement `created_at` is stored in
// UTC, so any "which calendar day did this happen on" bucketing MUST be taken
// in UTC+7, never in UTC and never from a viewer-supplied offset -- user
// directive Sep 1 2026: "the system should be based on UTC+7 ... all Cambodia
// ... not other timezone." Without the +7h shift, `date(created_at)` returns
// the UTC date, so a sale rung up at 00:30 local (17:30 UTC the previous day)
// lands on the previous calendar day and "Today" silently under-counts the
// morning.
//
// FORMAT ROBUSTNESS (critical): production `created_at` is a MIX of shapes --
// verified against prod D1: ALL sales are ISO `YYYY-MM-DDTHH:MM:SS.sssZ`, while
// most inventory_movements (and server CURRENT_TIMESTAMP writes) are space-
// separated `YYYY-MM-DD HH:MM:SS`. SQLite's date()/datetime()/strftime() parse
// BOTH, but a RAW STRING comparison against a datetime bound does NOT: at
// position 10 'T' (0x54) sorts after ' ' (0x20), so an ISO timestamp compared
// against a space-formatted datetime bound at the same instant misfiles (the
// row is dropped from its own day). So the PRECISE day predicate always
// normalizes through `date(col, '+7 hours')` (a real local calendar date,
// shape-agnostic). To keep it index-usable we AND in a redundant, permissive,
// DATE-ONLY pre-filter on the raw column: a bare `YYYY-MM-DD` bound is a prefix
// that sorts correctly against any same-or-later timestamp of either shape, so
// `col >= date(param,'-1 day')` / `col < date(param,'+1 day')` give the planner
// a sargable range on idx_*_created_pg while never excluding a valid row (a
// local day D lives entirely within the UTC dates {D-1, D}). The date()
// predicate then trims that superset to the exact local range.
//
// `col`/`param` are trusted SQL fragments (a column reference, a bound-param
// placeholder) -- never user input -- so string-building them is injection-safe.

/** Minutes east of UTC for the fixed business timezone (Asia/Phnom_Penh). */
export const BUSINESS_UTC_OFFSET_MINUTES = 420

export function isLocalRangeClock(value: unknown, end = false): value is string {
  return typeof value === 'string' && (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) || (end && value === '24:00'))
}

export function localRangeClockError(start: unknown, end: unknown): string | null {
  const startTime = String(start ?? '').trim(), endTime = String(end ?? '').trim()
  return (startTime && !isLocalRangeClock(startTime)) || (endTime && !isLocalRangeClock(endTime, true))
    ? 'Use valid 24-hour HH:MM times; 24:00 is allowed only as the range end.' : null
}

/** SQLite datetime modifier that shifts a stored UTC timestamp to local time. */
export const BUSINESS_TZ_FORWARD = '+7 hours'
/** SQLite datetime modifier that shifts a local wall-clock instant back to UTC. */
export const BUSINESS_TZ_BACK = '-7 hours'

// Promotion and discount windows. A date-only bound is a whole day of the business calendar: a start
// begins at 00:00 and an end lasts until that day is over; a bound that carries a time keeps its meaning.
// Sales captured before this rule hold date-only text that meant UTC midnight, so the captured-pool
// evaluator reads them through legacyWindowBound.
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const BUSINESS_OFFSET = `+${String(Math.floor(BUSINESS_UTC_OFFSET_MINUTES / 60)).padStart(2, '0')}:${String(BUSINESS_UTC_OFFSET_MINUTES % 60).padStart(2, '0')}`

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

/**
 * A promotion or discount bound column as the UTC instant it means: a date-only value is a whole
 * business day (promotionRules.ts windowOpen), anything else keeps its meaning. `start` is its first
 * instant, `end` the last one inside it, `over` the first one after it.
 */
export function dayBoundSql(col: string, bound: 'start' | 'end' | 'over', format = 'datetime'): string {
  const shift = bound === 'start' ? `'${BUSINESS_TZ_BACK}'`
    : bound === 'over' ? `'+1 day', '${BUSINESS_TZ_BACK}'`
      : `'+1 day', '${BUSINESS_TZ_BACK}', '${format === 'datetime' ? '-1 seconds' : '-0.001 seconds'}'`
  const shifted = format === 'datetime' ? `datetime(trim(${col}), ${shift})` : `strftime('${format}', trim(${col}), ${shift})`
  const kept = format === 'datetime' ? `datetime(${col})` : col
  return `CASE WHEN trim(${col}) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' THEN ${shifted} ELSE ${kept} END`
}

/** Local (UTC+7) calendar date of a UTC timestamp column, e.g. for GROUP BY. */
export function localDateExpr(col: string): string {
  return `date(${col}, '${BUSINESS_TZ_FORWARD}')`
}

/** Local (UTC+7) hour-of-day ('00'..'23') of a UTC timestamp column. */
export function localHourExpr(col: string): string {
  return `strftime('%H', ${col}, '${BUSINESS_TZ_FORWARD}')`
}

/** Local (UTC+7) wall-clock minute ('HH:MM') of a UTC timestamp column. */
export function localTimeExpr(col: string): string {
  return `strftime('%H:%M', ${col}, '${BUSINESS_TZ_FORWARD}')`
}

/**
 * "`col`'s local (UTC+7) time is within [startParam, endParam]". The SQL
 * handles both an ordinary daytime window and an overnight window such as
 * 22:00-02:00 without relying on a viewer-supplied timezone.
 */
export function localTimeRangeClause(col: string, startParam = '@startTime', endParam = '@endTime'): string {
  const localTime = localTimeExpr(col)
  return `((${startParam} <= ${endParam} AND ${localTime} BETWEEN ${startParam} AND ${endParam}) OR (${startParam} > ${endParam} AND (${localTime} >= ${startParam} OR ${localTime} <= ${endParam})))`
}

/** Local (UTC+7) year-month bucket of a UTC timestamp column. */
export function localMonthExpr(col: string): string {
  return `strftime('%Y-%m', ${col}, '${BUSINESS_TZ_FORWARD}')`
}

/** Local (UTC+7) ISO-ish year-week bucket of a UTC timestamp column. */
export function localWeekExpr(col: string): string {
  return `strftime('%Y-W%W', ${col}, '${BUSINESS_TZ_FORWARD}')`
}

/**
 * SQL expression for the CURRENT calendar date in the business timezone
 * (UTC+7). `date('now')` alone yields the UTC date, so during Cambodia's
 * 00:00-07:00 (still the previous UTC day) it would name yesterday.
 */
export function localTodayExpr(): string {
  return `date('now', '${BUSINESS_TZ_FORWARD}')`
}

/**
 * "`col`'s local (UTC+7) calendar date is on or after `param`" (a `YYYY-MM-DD`
 * bound param, or any SQL expression yielding one). The first term is the exact,
 * shape-agnostic check; the second is a redundant sargable date-only floor on
 * the raw column so idx_*_created_pg is used. A local day D's earliest UTC
 * instant is D-1 17:00, so the floor is `date(param, '-1 day')`.
 */
export function localDateAtOrAfter(col: string, param = '@startDate'): string {
  return `${localDateExpr(col)} >= ${param} AND ${col} >= date(${param}, '-1 day')`
}

/**
 * "`col`'s local (UTC+7) calendar date is on or before `param`". Exact check
 * plus a redundant sargable date-only ceiling on the raw column. A local day D's
 * latest UTC instant is D 16:59, so the ceiling `< date(param, '+1 day')` admits
 * all of the end day and never clips a valid row.
 */
export function localDateAtOrBefore(col: string, param = '@endDate'): string {
  return `${localDateExpr(col)} <= ${param} AND ${col} < date(${param}, '+1 day')`
}

/**
 * Full "`col`'s local (UTC+7) date is within [startParam, endParam]" clause:
 * exact date()-normalized bounds (shape-agnostic) AND-ed with a sargable
 * date-only pre-filter that keeps the created_at index usable.
 */
export function localDateRangeClause(col: string, startParam = '@startDate', endParam = '@endDate'): string {
  return `${localDateAtOrAfter(col, startParam)} AND ${localDateAtOrBefore(col, endParam)}`
}

/**
 * Whether an export that reads by id should walk the table itself. A closed range of 31 days or less is cheaper through its date
 * index; a longer or open one would be read again from that index at every step.
 */
export function walksByIdThroughTable(startDate?: string, endDate?: string): boolean {
  if (!startDate || !endDate) return true
  return !((Date.parse(endDate) - Date.parse(startDate)) / 86_400_000 < 31)
}

/**
 * "`col` falls on the CURRENT local (UTC+7) day" -- the "today" boundary taken
 * in the business timezone (a 00:30-local sale, 17:30 UTC the previous day,
 * still counts as today). Exact date() equality plus the sargable date-only
 * window around the current local date. Needs no bound param.
 */
export function localTodayRangeClause(col: string): string {
  const today = localTodayExpr()
  return `${localDateExpr(col)} = ${today} AND ${col} >= date(${today}, '-1 day') AND ${col} < date(${today}, '+1 day')`
}

/**
 * The current calendar date in the business timezone (UTC+7), 'YYYY-MM-DD', for
 * JS-side "today" DEFAULTS (e.g. an omitted date-range param). Mirrors
 * receiptNumber.ts's BUSINESS_UTC_OFFSET_MS; `new Date().toISOString()` alone
 * gives the UTC date, which names yesterday during Cambodia's 00:00-07:00.
 */
export function businessToday(nowMs: number = Date.now()): string {
  return new Date(nowMs + BUSINESS_UTC_OFFSET_MINUTES * 60 * 1000).toISOString().slice(0, 10)
}

/**
 * JS-side mirror of `localDateExpr(col)`: the local (UTC+7) calendar date,
 * 'YYYY-MM-DD', of an arbitrary stored UTC timestamp string. For matching a
 * small in-memory candidate set (e.g. a page of rows already fetched) where
 * writing SQL would mean a per-row correlated subquery -- see
 * cloudflare/src/routes/contacts.ts's AR/AP invoice-to-sale matcher. Accepts
 * either stored shape (ISO `T...Z` or SQLite's space-separated
 * `YYYY-MM-DD HH:MM:SS`, both UTC, per this file's FORMAT ROBUSTNESS note);
 * a naive (no zone) string is treated as UTC, matching SQLite's date().
 */
export function localDateOf(timestamp: string): string {
  const normalized = timestamp.includes('T') ? timestamp : timestamp.replace(' ', 'T')
  const withZone = /[zZ]|[+-]\d\d:?\d\d$/.test(normalized) ? normalized : `${normalized}Z`
  const ms = Date.parse(withZone)
  if (Number.isNaN(ms)) return ''
  return new Date(ms + BUSINESS_UTC_OFFSET_MINUTES * 60 * 1000).toISOString().slice(0, 10)
}
