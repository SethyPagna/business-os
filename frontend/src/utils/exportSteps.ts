import { fmtDateOnly } from './formatters.ts'
import { todayStr } from './dateHelpers.ts'

type Row = Record<string, unknown>
type DateRange = { startDate: string; endDate: string; startTime?: string; endTime?: string }

export interface ExportRequest {
  /** The chosen dates; null when the choice has none. Empty dates mean everything. */
  range: DateRange | null
  /** Aborted when the window closes or the choice changes: a reader stops asking for more. */
  signal: AbortSignal
  onProgress: (loaded: number, total: number) => void
}

export interface ExportAnswer {
  rows: Row[]
  /** How many rows there are, as counted by whoever holds them all: the server, or the page for a choice that is already on the screen. */
  total: number
  /** The reader could not reach the end (a limit, a page that did not come, a row that came twice). */
  stopped: boolean
  /** Belongs to this read alone and is asked right before its rows become a file. False closes the window; it says why itself. */
  stillCurrent?: () => boolean
}

/**
 * A step the server or the line refused, as a reason the window has words for in both languages. The transport's own English is
 * never shown; a failure without words leaves the window's general sentence alone.
 */
export function exportStepError(error: unknown): Error & { wordsKey?: string; wordsTime?: string } {
  const failure = (error || {}) as { status?: number; code?: string; messageKey?: string; pausedUntilText?: string; name?: string }
  const wordsKey = failure.messageKey
    || (failure.status === 403 ? 'permission_denied'
      : failure.status === 429 ? 'request_rate_limited'
        : failure.code === 'request_timeout' ? 'export_step_timeout'
          : failure.name === 'TypeError' ? 'resolve_refusal_network' : undefined)
  return Object.assign(new Error(''), { wordsKey, wordsTime: failure.pausedUntilText })
}

/** Rows that cannot be shown to be all of them never become a file. */
export function exportIsCut({ rows, total, stopped }: ExportAnswer): boolean {
  return stopped || !Number.isFinite(total) || rows.length < total
}

/** "01/12/2026 08:00 – 27/12/2026 20:00"; empty when no date is chosen. */
export function exportRangeText({ startDate, endDate, startTime, endTime }: DateRange): string {
  const side = (date: string, time?: string) => (date ? [fmtDateOnly(date), time].filter(Boolean).join(' ') : '')
  const from = side(startDate, startTime)
  const to = side(endDate, endTime)
  if (!from && !to) return ''
  return from === to ? from : `${from || '…'} – ${to || '…'}`
}

/** The end of the file name. Two different choices of time never give the same name. */
export function exportRangeSuffix(range: DateRange | null): string {
  if (!range) return todayStr()
  const { startDate, endDate, startTime, endTime } = range
  const side = (date: string, time?: string) => [date, (time || '').replace(':', '')].filter(Boolean).join('_')
  if (!startDate && !endDate) return `all-dates-${todayStr()}`
  if (!endDate) return `from-${side(startDate, startTime)}`
  if (!startDate) return `to-${side(endDate, endTime)}`
  const from = side(startDate, startTime)
  const to = side(endDate, endTime)
  return from === to ? from : `${from}_to_${to}`
}

type Step<T> = { rows: T[]; next: string | null; total?: number | null }

/**
 * Walks a list to its end by the place the server names in each answer (`next`; null after the last row). The first answer carries
 * the count; without one the walk cannot be shown to be whole. A place named twice, an answer without rows before the end, or a row
 * that comes twice ends the walk as stopped: a repeated row means another one was skipped.
 */
export async function readAllByCursor<T>(
  readStep: (after: string | null, signal: AbortSignal) => Promise<Step<T>>,
  keyOf: (row: T) => string | number,
  { signal, onProgress }: Pick<ExportRequest, 'signal' | 'onProgress'>,
): Promise<{ rows: T[]; total: number; stopped: boolean }> {
  const rows: T[] = []
  const held = new Set<string | number>()
  const places = new Set<string>()
  let total = Number.NaN
  let after: string | null = null
  for (;;) {
    signal.throwIfAborted()
    const step: Step<T> = await readStep(after, signal)
    signal.throwIfAborted()
    if (after === null) total = step.total ?? Number.NaN
    rows.push(...step.rows)
    for (const row of step.rows) held.add(keyOf(row))
    onProgress(rows.length, Number.isFinite(total) ? total : 0)
    if (held.size !== rows.length) return { rows, total, stopped: true }
    if (step.next === null) return { rows, total, stopped: false }
    if (places.has(step.next) || !step.rows.length) return { rows, total, stopped: true }
    places.add(step.next)
    after = step.next
  }
}
