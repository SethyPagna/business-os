// Counts typed per received date (read switch `ic_lot_counts`) and the direct Set from a row. Pure functions: the page keeps the state, these decide what a typed figure means.
//
// A product's count is ONE total the person types. A date line is what was typed on one received date (counted) against the figure the screen showed (seen); typed dates must add up to the total.
import type { InventoryCheckLotRow } from '../../types/inventoryChecks.ts'
import type { StockKindNoteAsks } from '../../utils/stockKindNote.ts'
import type { StockConflictAnswer } from './stockAnswerPatch.ts'

/** What is typed on one received date of a row, with the figure the row showed when it was typed. Keyed by batch id. */
export type LotDraft = Readonly<Record<string, { count: string; seen: number }>>

export type SubmissionLotLine = { productId: number; countedQuantity: number; seenQuantity: number | null; lots: Array<{ batchId: number; scope: 'lot'; counted: number; seen: number }>; checked: boolean; note?: string; stock_reason?: string }

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/** Typed count text: blank is "no count", a non-negative decimal is a count, anything else is invalid. */
export function lotCountOf(text: string): { kind: 'empty' } | { kind: 'invalid' } | { kind: 'valid'; value: number } {
  const trimmed = text.trim()
  if (trimmed === '') return { kind: 'empty' }
  const value = Number(trimmed)
  return /^\d*(?:\.\d*)?$/.test(trimmed) && Number.isFinite(value) && value >= 0 ? { kind: 'valid', value } : { kind: 'invalid' }
}

/** The dates a person has typed on, the sum of their counts and of what they saw, and whether every typed figure is a number. */
export function lotTotals(lots: LotDraft | undefined): { dates: number; counted: number; seen: number; valid: boolean } {
  let dates = 0, counted = 0, seen = 0, valid = true
  for (const entry of Object.values(lots ?? {})) {
    const count = lotCountOf(entry.count)
    if (count.kind === 'empty') continue
    if (count.kind === 'invalid') { valid = false; continue }
    dates++; counted += count.value; seen += entry.seen
  }
  const round = (value: number) => Math.round(value * 10000) / 10000
  return { dates, counted: round(counted), seen: round(seen), valid }
}

/** One stocked received date of a row: the batch and the day it was received (what the person is told is missing). */
export type StockedDate = { batchId: number; receivedAt: string | null }

/**
 * The stocked received dates (quantity above 0 at the branch) a row lists, or undefined when the row cannot say: its dates are not loaded, it holds more than one count can carry (lots_more: the server
 * exempts it), or they may be out of date (lots_stale: the server decides). The server refuses a count of a product that names some of these dates but not all.
 */
export function stockedDatesOf(product: { lot_rows?: readonly InventoryCheckLotRow[]; lots_more?: boolean; lots_stale?: boolean }): StockedDate[] | undefined {
  if (!Array.isArray(product.lot_rows) || product.lots_more === true || product.lots_stale === true) return undefined
  return product.lot_rows.filter(row => row.quantity > 0).map(row => ({ batchId: row.batchId, receivedAt: row.receivedAt ?? null }))
}

/** The stocked dates a count by date leaves out: no valid figure typed on them. Empty when nothing is known to be missing (the server's refusal stays the backstop). */
export function uncountedDates(stocked: readonly StockedDate[] | undefined, lots: LotDraft | undefined): StockedDate[] {
  if (!stocked?.length) return []
  const named = new Set(Object.entries(lots ?? {}).filter(([, entry]) => lotCountOf(entry.count).kind === 'valid').map(([batch]) => batch))
  return stocked.filter(date => !named.has(String(date.batchId)))
}

const EPSILON = 1e-9
const round4 = (value: number) => Math.round(value * 10000) / 10000

/** What a count needs from a row to be judged against its dates. */
export type DatedProduct = { quantity?: number | null; lot_rows?: readonly InventoryCheckLotRow[]; empty_lot_rows?: readonly InventoryCheckLotRow[]; lots_more?: boolean; lots_stale?: boolean }

/** The stocked dates do not add up to the branch total (either direction): some units are on no date, or a date holds units the branch does not. */
export function datesMissBranch(quantity: number | null | undefined, rows: ReadonlyArray<{ quantity: number }> | undefined): boolean {
  if (!finite(quantity) || !rows) return false
  return Math.abs(round4(rows.reduce((sum, row) => sum + Math.max(0, row.quantity), 0)) - round4(quantity)) > EPSILON
}

/** Dates cannot tell the whole story of this product, so it is counted as one total: the server refused it by date, the row holds more dates than it carries, or its dates miss the branch total. */
export function countsByTotal(product: DatedProduct, draft?: { totalOnly?: boolean }): boolean {
  if (draft?.totalOnly === true) return true
  return product.lots_stale !== true && (product.lots_more === true || datesMissBranch(product.quantity, product.lot_rows))
}

export type CountCheck =
  | { kind: 'no_total' } | { kind: 'invalid' } | { kind: 'unknown' } | { kind: 'moved' }
  | { kind: 'missing'; by: number } | { kind: 'too_many'; by: number }
  | { kind: 'left'; left: number }
  | { kind: 'done'; difference: number; datesDiffer: boolean }

const quantitiesByBatch = (product: DatedProduct) => new Map([...product.empty_lot_rows ?? [], ...product.lot_rows ?? []].map(row => [String(row.batchId), row.quantity]))

/**
 * A count is one total per product; dates typed as well must add up to it. The ONE rule the row, the count window, the status and Submit read. `count` is the typed total, never a sum of the dates.
 * `unknown` (no stock figure, or the row cannot say its dates) is never "nothing left".
 */
export function countCheck(product: DatedProduct, draft: { count: string; lots?: LotDraft } | undefined): CountCheck {
  const total = lotCountOf(draft?.count ?? ''), totals = lotTotals(draft?.lots), now = product.quantity
  if (total.kind === 'invalid' || !totals.valid) return { kind: 'invalid' }
  if (total.kind === 'empty') return { kind: 'no_total' }
  if (!totals.dates) return finite(now) ? { kind: 'done', difference: round4(total.value - now), datesDiffer: false } : { kind: 'unknown' }
  const held = quantitiesByBatch(product)
  const typed = Object.entries(draft!.lots!).filter(([, entry]) => lotCountOf(entry.count).kind === 'valid')
  const stocked = stockedDatesOf(product)
  if (stocked && (datesMissBranch(now, product.lot_rows) || typed.some(([batch, entry]) => Math.abs((held.get(batch) ?? 0) - entry.seen) > EPSILON))) return { kind: 'moved' }
  const gap = round4(total.value - totals.counted)
  if (gap > 0) return { kind: 'missing', by: gap }
  if (gap < 0) return { kind: 'too_many', by: -gap }
  if (!stocked || !finite(now)) return { kind: 'unknown' }
  const left = uncountedDates(stocked, draft!.lots).length
  if (left > 0) return { kind: 'left', left }
  return { kind: 'done', difference: round4(total.value - now), datesDiffer: typed.some(([, entry]) => Math.abs(Number(entry.count) - entry.seen) > EPSILON) }
}

/** The words for a count whose dates do not fit its total, or '' when there is nothing to say. */
export function countCheckText(tr: (key: string, fallback: string) => string, check: CountCheck | null): string {
  if (check?.kind === 'missing') return tr('inventory_check_dates_missing', '{n} missing').replace('{n}', String(check.by))
  if (check?.kind === 'too_many') return tr('inventory_check_dates_too_many', '{n} too many').replace('{n}', String(check.by))
  return check?.kind === 'left' ? datesLeftText(tr, check.left) : ''
}

/** "Count is right" on a count typed by date: each figure is now measured against what its date holds now. Undefined when the row cannot say. */
export function lotsSeenNow(product: DatedProduct, lots: LotDraft | undefined): LotDraft | undefined {
  if (!lots || !stockedDatesOf(product)) return undefined
  const held = quantitiesByBatch(product)
  return Object.fromEntries(Object.entries(lots).map(([batch, entry]) => [batch, { ...entry, seen: held.get(batch) ?? 0 }]))
}

export function datesLeftText(tr: (key: string, fallback: string) => string, left: number): string {
  return left === 1 ? tr('inventory_check_date_left', '1 date left') : tr('inventory_check_dates_left', '{count} dates left').replace('{count}', String(left))
}

/** The dates of a submission line: only the ones a person typed on, each with the figure it showed. */
export function lotLines(lots: LotDraft | undefined): SubmissionLotLine['lots'] {
  const entries: SubmissionLotLine['lots'] = []
  for (const [batch, entry] of Object.entries(lots ?? {})) {
    const count = lotCountOf(entry.count)
    if (count.kind !== 'valid' || !Number.isSafeInteger(Number(batch)) || Number(batch) <= 0 || !finite(entry.seen)) continue
    entries.push({ batchId: Number(batch), scope: 'lot', counted: count.value, seen: entry.seen })
  }
  return entries.sort((a, b) => a.batchId - b.batchId)
}

/** A typed total or a typed date that is not the figure shown when it was typed. */
export function countDiffers(draft: { count: string; seen: number | null; lots?: LotDraft }): boolean {
  const total = lotCountOf(draft.count)
  return (total.kind === 'valid' && draft.seen !== null && Math.abs(total.value - draft.seen) > EPSILON) || lotLines(draft.lots).some(line => Math.abs(line.counted - line.seen) > EPSILON)
}

/** What a typed count asks: below stock a Reason and a Note; above it, or with units on other dates, only the Note; a match asks nothing. */
export function countAsks(draft: { count: string; seen: number | null; lots?: LotDraft }): StockKindNoteAsks | null {
  if (!countDiffers(draft)) return null
  const total = lotCountOf(draft.count)
  return total.kind === 'valid' && draft.seen !== null && draft.seen - total.value > EPSILON ? 'reason-note' : 'note'
}

/** What one line costs against the submission's cap: a line carries one entry per received date, a plain line (one total) counts as one. The server counts the same way. */
export const submissionLineCost = (line: object): number => Math.max(1, (line as { lots?: readonly unknown[] }).lots?.length ?? 1)

/**
 * The lines one submission sends, and the ones that wait for the next. A submission is refused above the plan's line cap (capabilities.lotLinesPerSubmission) and above its product cap
 * (capabilities.productsPerSubmission: the JavaScript time of one request grows with its products), so the page sends the longest run of lines, in order, that fits BOTH and keeps the rest as drafts:
 * nothing is half-written (each submission is atomic) and nothing is lost. An unknown cap does not limit (the server decides). A line is one product.
 * `send` is empty only when the first product alone is over the line cap, which the page explains instead of sending.
 */
export function splitSubmission<T extends object>(lines: readonly T[], cap: number | undefined, maxProducts?: number): { send: T[]; left: T[] } {
  const lineCap = typeof cap === 'number' && Number.isFinite(cap) && cap >= 1 ? cap : Infinity
  const productCap = typeof maxProducts === 'number' && Number.isFinite(maxProducts) && maxProducts >= 1 ? maxProducts : Infinity
  if (lineCap === Infinity && productCap === Infinity) return { send: [...lines], left: [] }
  let used = 0, count = 0
  for (const line of lines) {
    const cost = submissionLineCost(line)
    if (used + cost > lineCap || count + 1 > productCap) break
    used += cost; count++
  }
  return { send: lines.slice(0, count), left: lines.slice(count) }
}

export type IncompleteLots = { productId: number; lots: InventoryCheckLotRow[] }

/**
 * A count refused because it named some, not all, of a product's stocked received dates (409 inventory_check_lots_incomplete) carries the dates each such product holds now. The page takes them
 * into its rows (patchWiredLots) and keeps every typed count: the person counts the date that was missing and submits again. Null when the refusal carries no list (the page then reloads as it does for a stale figure).
 */
export function incompleteLotAnswers(cause: unknown): IncompleteLots[] | null {
  const found = [cause, (cause as { body?: unknown } | null)?.body, (cause as { data?: unknown } | null)?.data]
    .map(candidate => (candidate as { lots?: unknown } | null)?.lots).find(Array.isArray) as Array<{ productId?: unknown; lots?: unknown }> | undefined
  if (!found) return null
  const answers: IncompleteLots[] = []
  for (const entry of found) {
    const productId = Number(entry?.productId)
    if (!Number.isSafeInteger(productId) || productId <= 0 || !Array.isArray(entry.lots)) continue
    const lots = (entry.lots as Array<Partial<InventoryCheckLotRow>>).filter(lot => Number.isSafeInteger(Number(lot?.batchId)) && finite(Number(lot?.quantity))).map((lot): InventoryCheckLotRow => ({
      batchId: Number(lot.batchId), receivedAt: lot.receivedAt ?? null, expiry: lot.expiry ?? null, quantity: Number(lot.quantity), lotCode: lot.lotCode ?? null, batchNumber: lot.batchNumber ?? null }))
    answers.push({ productId, lots })
  }
  return answers.length ? answers : null
}

export type StaleLot = { productId: number; name: string; batchId: number; receivedAt: string | null; was: number | null; now: number }

/**
 * A count refused because the stock it was typed against has moved (409 inventory_check_stock_changed) names the figures the server found. Each becomes the stale-quantity
 * answer a Set refusal carries, so the rows take the new figures without a read; the branch total of a row moves by what its date moved. Null when the refusal carries none
 * (an older server): the page then reloads as it always did.
 */
export function staleLotFigures(cause: unknown, products: ReadonlyArray<{ id: number | string; name: string; quantity?: number | null; lot_rows?: InventoryCheckLotRow[] }>, branchId: number):
  { conflicts: StockConflictAnswer[]; changed: StaleLot[] } | null {
  const found = [cause, (cause as { body?: unknown } | null)?.body, (cause as { data?: unknown } | null)?.data]
    .map(candidate => (candidate as { current?: unknown } | null)?.current).find(Array.isArray) as Array<{ productId?: unknown; batchId?: unknown; scope?: unknown; quantity?: unknown }> | undefined
  if (!found || !found.length || !Number.isSafeInteger(branchId) || branchId <= 0) return null
  const conflicts: StockConflictAnswer[] = [], changed: StaleLot[] = []
  const moved = new Map<number, number>()
  for (const entry of found) {
    const productId = Number(entry.productId), batchId = Number(entry.batchId), quantity = Number(entry.quantity)
    const product = products.find(candidate => Number(candidate.id) === productId)
    if (!product || !finite(quantity) || !finite(product.quantity)) continue
    const row = product.lot_rows?.find(candidate => candidate.batchId === batchId)
    if (!row) continue
    const branchQuantity = Math.max(0, product.quantity + (moved.get(productId) ?? 0) + quantity - row.quantity)
    moved.set(productId, (moved.get(productId) ?? 0) + quantity - row.quantity)
    conflicts.push({ productId, branchId, batchId, current: { lotQuantity: quantity, branchQuantity } })
    changed.push({ productId, name: product.name, batchId, receivedAt: row.receivedAt, was: row.quantity, now: quantity })
  }
  return conflicts.length ? { conflicts, changed } : null
}

/** The draft as it is counted. Where a product's dates cannot tell the whole story it is counted as one total only: any figures typed on dates are not shown or judged. */
export function draftAsCounted<D extends { lots?: LotDraft }>(product: Parameters<typeof countsByTotal>[0], draft: (D & NonNullable<Parameters<typeof countsByTotal>[1]>) | undefined, lotCounts: boolean): { draft: D | undefined; oneTotal: boolean } {
  const oneTotal = lotCounts && countsByTotal(product, draft)
  return { oneTotal, draft: oneTotal && draft && Object.keys(draft.lots ?? {}).length ? { ...draft, lots: undefined } : draft }
}
