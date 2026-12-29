import { normalizeToIsoDate } from './batchCode'
import { quantityCellText } from './importQuantities'

// Date cells of a file import whose header names no order: the date of a sale, an expiry, the days of a discount.
// "31/12/2026" says itself which number is the day. "05/01/2027" does not: it takes the order that the other dates of the file
// prove, and when they prove none the row is refused, never read one way in silence.
// The received date of a products file or a stock sheet is not read here: its header names the order (lib/batchCode.ts readBatchDateCell).

export const IMPORT_DATE_COLUMNS: readonly string[] = ['sale_date', 'expiry_date', 'discount_starts_at', 'discount_ends_at']
/** The day a contact was added, under every name the template ever had: the first filled one counts. */
export const CONTACT_DATE_COLUMNS: readonly string[] = ['created_date', 'created_at', 'created', 'join_date', 'date_joined']
/** The one date of an inventory file is in "date", a header that names no order. */
export const importDateColumns = (type: string | null | undefined): readonly string[] => (
  type === 'inventory' ? ['date', 'received_date'] : ['customers', 'suppliers', 'delivery_contacts'].includes(String(type)) ? CONTACT_DATE_COLUMNS : IMPORT_DATE_COLUMNS)
export type DateOrderEvidence = { dayFirst?: boolean; monthFirst?: boolean }
export type ImportDate =
  | { kind: 'blank' }
  | { kind: 'date'; date: string; time: string }
  | { kind: 'refused'; code: 'import_date_unreadable' | 'import_date_unclear'; message: string; params: Record<string, string> }
export type DateRefusal = Extract<ImportDate, { kind: 'refused' }>

export function unreadableDate(value: unknown): DateRefusal {
  const shown = quantityCellText(value).slice(0, 40)
  return {
    kind: 'refused', code: 'import_date_unreadable', params: { value: shown },
    message: `The date "${shown}" cannot be read. Write it as year-month-day, for example 2027-01-31.`,
  }
}

const TIME = String.raw`((?:[ T]\d{1,2}:\d{2}.*)?)$`
const ISO = new RegExp(String.raw`^(\d{4}-\d{1,2}-\d{1,2})` + TIME)
const SHORT = new RegExp(String.raw`^(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})` + TIME)

function shortDate(value: unknown): { first: number; second: number; slashed: string; time: string } | null {
  const parts = SHORT.exec(quantityCellText(value))
  return parts ? { first: Number(parts[1]), second: Number(parts[3]), slashed: `${parts[1]}/${parts[3]}/${parts[4]}`, time: parts[5] } : null
}

export function rowHasShortDate(row: Record<string, unknown>, columns = IMPORT_DATE_COLUMNS): boolean {
  return columns.some((column) => Boolean(row[column]) && shortDate(row[column]) != null)
}

/** What the dates of a row prove about the order of the whole file. */
export function addRowDateEvidence(evidence: DateOrderEvidence, row: Record<string, unknown>, columns = IMPORT_DATE_COLUMNS): DateOrderEvidence {
  let next = evidence
  for (const column of columns) {
    const short = row[column] ? shortDate(row[column]) : null
    if (!short) continue
    if (short.first > 12 && short.second <= 12 && !next.dayFirst) next = { ...next, dayFirst: true }
    if (short.second > 12 && short.first <= 12 && !next.monthFirst) next = { ...next, monthFirst: true }
  }
  return next
}

export function readImportDate(value: unknown, evidence: DateOrderEvidence = {}): ImportDate {
  const text = quantityCellText(value)
  if (!text) return { kind: 'blank' }
  const shown = text.slice(0, 40)
  const iso = ISO.exec(text)
  const short = iso ? null : shortDate(text)
  const dayFirst = short && normalizeToIsoDate(short.slashed, 'day-first')
  const monthFirst = short && normalizeToIsoDate(short.slashed, 'month-first')
  if (short && dayFirst && monthFirst && dayFirst !== monthFirst && Boolean(evidence.dayFirst) === Boolean(evidence.monthFirst)) {
    return {
      kind: 'refused', code: 'import_date_unclear', params: { value: shown, first: dayFirst, second: monthFirst },
      message: `The date "${shown}" can be ${dayFirst} or ${monthFirst}. Write it as year-month-day.`,
    }
  }
  const date = iso ? normalizeToIsoDate(iso[1], 'day-first') : dayFirst && monthFirst ? (evidence.monthFirst ? monthFirst : dayFirst) : dayFirst || monthFirst
  const time = date && readClock(date, iso ? iso[2] : short!.time)
  return date && time != null ? { kind: 'date', date, time } : unreadableDate(value)
}

/** The time as typed when it can be read later ("9:05", "2:30 PM", "24:00" for the end of the day); null for one no clock shows ("25:00"). */
function readClock(date: string, time: string): string | null {
  const spaced = ` ${time.slice(1).replace(/(\d)([ap]m)$/i, '$1 $2')}`
  return [time, spaced].find((clock) => !Number.isNaN(Date.parse(`${date}${clock}`))) ?? null
}

/** The moment of a cell that was read. A time without a zone is on the clock of `zone`. */
export function momentOf({ date, time }: { date: string; time: string }, zone: 'UTC' | 'GMT+0700'): string {
  const clock = time.replace(/^[ T]/, '').trim() || '00:00'
  return new Date(`${date} ${clock}${/(?:Z|UTC|[+-]\d{1,2}:?\d{2})$/i.test(clock) ? '' : ` ${zone}`}`).toISOString()
}

/** The warning on the row of a saved contact: it keeps the day it was added, whatever the file says. */
export const CONTACT_DATE_NOT_USED = 'contact_date_not_used'
/** The moment a contact was added. A time without a zone is UTC, as this app's own export writes it. */
export function readContactDate(row: Record<string, unknown>): { at: string | null; refused: DateRefusal | null } {
  let at: string | null = null
  for (const column of CONTACT_DATE_COLUMNS) {
    const cell = readImportDate(row[column])
    if (cell.kind === 'blank') continue
    if (cell.kind === 'refused') return { at: null, refused: cell }
    at ??= momentOf(cell, 'UTC')
  }
  return { at, refused: null }
}

/** Dates whose order is clear are year-month-day from here on; every other cell stays as typed and is judged with its row. */
export function settleDateRow<T extends Record<string, unknown>>(row: T, evidence: DateOrderEvidence, columns = IMPORT_DATE_COLUMNS): T {
  let next = row
  for (const column of columns) {
    if (!row[column] || !shortDate(row[column])) continue
    const read = readImportDate(row[column], evidence)
    if (read.kind === 'date') next = { ...next, [column]: `${read.date}${read.time}`, [`_typed_${column}`]: row[column] }
  }
  return next
}

/** The cell as the file has it: what a product already holds word for word is no change, whatever it means. */
export function dateCellAsTyped(row: Record<string, unknown>, column: string): string {
  return String(row[`_typed_${column}`] ?? row[column] ?? '').trim()
}
