// The choices behind Products -> Conflicts -> missing details and category names: what each box holds, what is ticked, what will be
// written and in what parts.
import { foldNativeDigits } from './searchMatch.ts'
import type { ProductBrandDouble, ProductFillField, ProductFillItem, ProductFillResult, ProductMissingRow, ProductNameChange, ProductPromotionName } from '../api/productWriteTransport.ts'

export const PRODUCT_FILL_CHUNK = 50
export const PRODUCT_FILL_PAGE_SIZE = 50
export const PRODUCT_FILL_FIELDS: readonly ProductFillField[] = ['brand', 'category', 'unit', 'barcode']
export type FillOptions = Record<'brand' | 'category' | 'unit', readonly string[]>

/** What the person did to one line: boxes they changed and whether they ticked or unticked it. */
export type RowEdit = { values?: Partial<Record<ProductFillField, string>>; ticked?: boolean }

/** The missing fields of a line that the chosen chips ask about; no chip means all of them. */
export const shownFields = (row: ProductMissingRow, chosen: ReadonlySet<ProductFillField>): ProductFillField[] =>
  row.need.filter((field) => !chosen.size || chosen.has(field))

export const missingRows = (rows: ProductMissingRow[], chosen: ReadonlySet<ProductFillField>): ProductMissingRow[] =>
  rows.filter((row) => shownFields(row, chosen).length)

export const proposalOf = (row: ProductMissingRow, field: ProductFillField) => (field === 'barcode' ? null : row[field])

/** A barcode is never proposed. */
export const boxValue = (row: ProductMissingRow, field: ProductFillField, edit?: RowEdit): string =>
  edit?.values?.[field] ?? proposalOf(row, field)?.value ?? ''

/** A stored proposal says itself; the app's own rule is sure for a brand only. */
export function proposalSure(row: ProductMissingRow, field: ProductFillField): boolean {
  const proposal = proposalOf(row, field)
  if (!proposal) return false
  return proposal.source === 'stored' ? proposal.sure === true : field === 'brand'
}

/** A value that may be saved: a name from the list or the proposed one; a barcode that is more than zeros. */
export function validValue(row: ProductMissingRow, field: ProductFillField, value: string, options: FillOptions): boolean {
  if (field === 'barcode') {
    const code = foldNativeDigits(value).trim()
    return code.length <= 100 && !/^0*$/.test(code)
  }
  return value !== '' && (options[field].includes(value) || proposalOf(row, field)?.value === value)
}

/** Ticked beforehand only when every proposal on the line is sure; a box the person fills ticks the line. */
export function rowTicked(row: ProductMissingRow, fields: ProductFillField[], edit?: RowEdit): boolean {
  if (edit?.ticked !== undefined) return edit.ticked
  if (fields.some((field) => edit?.values?.[field])) return true
  const proposed = fields.filter((field) => proposalOf(row, field))
  return proposed.length > 0 && proposed.every((field) => proposalSure(row, field))
}

export function missingItems(rows: ProductMissingRow[], chosen: ReadonlySet<ProductFillField>, edits: ReadonlyMap<number, RowEdit>, options: FillOptions): ProductFillItem[] {
  return missingRows(rows, chosen).flatMap((row) => {
    const edit = edits.get(row.id)
    const fields = shownFields(row, chosen)
    if (!rowTicked(row, fields, edit)) return []
    const values = fields.flatMap((field) => {
      // A line ticked only by typing or scanning into one box does not take an unsure value from another with it.
      if (edit?.ticked === undefined && edit?.values?.[field] === undefined && !proposalSure(row, field)) return []
      const value = boxValue(row, field, edit)
      return validValue(row, field, value, options) ? [[field, (field === 'barcode' ? foldNativeDigits(value) : value).trim()]] : []
    })
    return values.length ? [{ id: row.id, updated_at: row.updated_at, ...Object.fromEntries(values) }] : []
  })
}

export const fieldCounts = (items: ProductFillItem[]): Array<{ field: ProductFillField; count: number }> =>
  PRODUCT_FILL_FIELDS.map((field) => ({ field, count: items.filter((item) => item[field] !== undefined).length })).filter((entry) => entry.count)

/** What typing in a picker means: a name from the list is chosen, anything else is unfinished text and never filled in.
 * A space at the end is unfinished too, so a longer name that begins with a shorter one can be typed. */
export function typedValue(options: readonly string[], text: string): string {
  const typed = text.trimStart().toLowerCase()
  return (typed ? options.find((item) => item === text) ?? options.find((item) => item.toLowerCase() === typed) : undefined) ?? text
}

/** When the box is left, a space at its end is no longer "still typing". */
export function blurredValue(options: readonly string[], current: string): string {
  if (current === current.trim()) return current
  const trimmed = typedValue(options, current.trim())
  return options.includes(trimmed) ? trimmed : current
}

// --- category names ---------------------------------------------------------------------------------------------------------------

/** `from` is set for a whole old name that moves to one new name; otherwise the products are sorted one by one under `to`. */
export type NameGroup = { key: string; from: string | null; to: string; changes: ProductNameChange[] }

export function nameGroups(names: ProductNameChange[], counts: Record<string, number>): NameGroup[] {
  const byFrom = new Map<string, ProductNameChange[]>()
  for (const change of names) byFrom.set(change.from, [...byFrom.get(change.from) ?? [], change])
  const whole: NameGroup[] = []
  const sorted = new Map<string, ProductNameChange[]>()
  for (const [from, changes] of byFrom) {
    if (changes.length === counts[from] && changes.every((change) => change.to === changes[0].to)) {
      whole.push({ key: `w:${from}`, from, to: changes[0].to, changes })
    } else {
      for (const change of changes) sorted.set(change.to, [...sorted.get(change.to) ?? [], change])
    }
  }
  const unsureFirst = (a: ProductNameChange, b: ProductNameChange) => Number(a.sure) - Number(b.sure) || a.name.localeCompare(b.name)
  return [
    ...whole.sort((a, b) => b.changes.length - a.changes.length || a.to.localeCompare(b.to)),
    ...[...sorted].sort((a, b) => a[0].localeCompare(b[0])).map(([to, changes]) => ({ key: `s:${to}`, from: null, to, changes: [...changes].sort(unsureFirst) })),
  ]
}

export type NameEdits = { ticks: ReadonlyMap<number, boolean>; targets: ReadonlyMap<number, string> }
export const nameTicked = (change: ProductNameChange, edits: NameEdits): boolean => edits.ticks.get(change.id) ?? change.sure
export const nameTarget = (change: ProductNameChange, edits: NameEdits): string => edits.targets.get(change.id) ?? change.to

export function nameItems(names: ProductNameChange[], edits: NameEdits, options: readonly string[]): ProductFillItem[] {
  return names.flatMap((change) => {
    const to = nameTarget(change, edits)
    if (!nameTicked(change, edits) || to === change.from || !(options.includes(to) || to === change.to)) return []
    return [{ id: change.id, category: to, from: change.from }]
  })
}

export function targetCounts(items: ProductFillItem[]): Array<{ value: string; count: number }> {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item.category!, (counts.get(item.category!) ?? 0) + 1)
  return [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
}

/** A whole move: every product of some old name is among the lines and no other product keeps the name, so it leaves the list. */
export function namesLeave(items: ProductFillItem[], counts: Record<string, number>, held: string[] = []): boolean {
  const moving = new Map<string, number>()
  for (const item of items) if (item.from !== undefined) moving.set(item.from, (moving.get(item.from) ?? 0) + 1)
  return [...moving].some(([from, count]) => count === counts[from] && !held.includes(from))
}

// --- promotions held by a name ----------------------------------------------------------------------------------------------------

/** One brand or category that goes from a name (empty when none) to another. */
export type NameMove = { field: 'brand' | 'category'; from: string; to: string }

export const itemMoves = (items: ProductFillItem[]): NameMove[] => items.flatMap((item) => [
  ...(item.brand === undefined ? [] : [{ field: 'brand' as const, from: '', to: item.brand }]),
  ...(item.category === undefined ? [] : [{ field: 'category' as const, from: item.from ?? '', to: item.category }]),
])

/** The sentence for the confirm window, or '': a price moves when a product starts or stops carrying a promotion's name. */
export function promoWarning(promotions: ProductPromotionName[], moves: NameMove[], t: (key: string) => string | undefined): string {
  const key = (value: string) => value.trim().toLowerCase()
  const names = [...new Set(promotions.filter((promo) => moves.some((move) => move.field === promo.field
    && (key(move.from) === key(promo.name)) !== (key(move.to) === key(promo.name)))).map((promo) => promo.title || promo.name))]
  if (!names.length) return ''
  const listed = names.slice(0, 3).map((name) => `'${name}'`).join(', ') + (names.length > 3 ? ' …' : '')
  const text = names.length === 1 ? t('product_fill_promo') || 'Prices change: {names} uses this name.'
    : t('product_fill_promos') || 'Prices change: {names} use this name.'
  return text.replace('{names}', () => listed)
}

/** The products an Undo left as they are (the answer's `kept`), in one sentence. */
export function keptSentence(names: string[], t: (key: string) => string | undefined): string {
  const listed = names.slice(0, 5).join(', ') + (names.length > 5 ? ' …' : '')
  const text = names.length === 1 ? t('product_fill_kept_one') || '{count} was changed meanwhile and stays: {names}'
    : t('product_fill_kept') || '{count} were changed meanwhile and stay: {names}'
  return text.replace('{count}', () => String(names.length)).replace('{names}', () => listed)
}

export type FillDone = { historyIds: number[]; saved?: number; cut?: boolean }

/** What the Undo button covers after a press: after a cut, the earlier presses of the same work too. */
export function carriedUndo(before: FillDone | null, result: StepResult): Required<FillDone> | null {
  const earlier = before?.cut ? before : null
  const historyIds = [...new Set([...earlier?.historyIds ?? [], ...result.historyIds])]
  return historyIds.length ? { historyIds, saved: (earlier?.saved ?? 0) + result.saved, cut: Boolean(result.error) } : null
}

/**
 * Undoes the records newest first and answers the products left as they are. A record leaves the list once it is undone (or was
 * already undone elsewhere), so after a cut pressing again goes on with the rest.
 */
export async function undoRecords(ids: number[], send: (id: number) => Promise<unknown>, onLeft: (left: number[]) => void): Promise<string[]> {
  const kept: string[] = []
  let left = ids
  for (const id of [...ids].reverse()) {
    for (let tries = 1; ; tries++) {
      try {
        kept.push(...(await send(id) as { kept?: string[] } | null)?.kept ?? [])
      } catch (error) {
        const code = (error as { code?: string }).code
        // A late save added to the record while it was being undone: it is still to be undone.
        if (code === 'undo_record_grew' && tries < 3) continue
        if (code !== 'undo_history_stale') throw error
      }
      break
    }
    left = left.filter((other) => other !== id)
    onLeft(left)
  }
  return kept
}

// --- one press, many batches ------------------------------------------------------------------------------------------------------

export function fillChunks<T>(items: T[], size = PRODUCT_FILL_CHUNK): T[][] {
  const chunks: T[][] = []
  for (let at = 0; at < items.length; at += size) chunks.push(items.slice(at, at + size))
  return chunks
}

export type StepResult = { saved: number; skipped: string[]; historyIds: number[]; error: unknown }

/** Sends the batches one after another into one undo record. A cut stops the loop: the batches before it are saved and counted. */
export async function saveInChunks(items: ProductFillItem[], send: (chunk: ProductFillItem[], stepId: number | null) => Promise<ProductFillResult>,
  onProgress: (done: number) => void): Promise<StepResult> {
  const result: StepResult = { saved: 0, skipped: [], historyIds: [], error: null }
  let stepId: number | null = null
  let sent = 0
  try {
    for (const chunk of fillChunks(items)) {
      const answer = await send(chunk, stepId)
      result.saved += answer.filled
      result.skipped.push(...answer.skipped.map((entry) => entry.name))
      stepId = answer.action_history_id || stepId
      if (answer.action_history_id && !result.historyIds.includes(answer.action_history_id)) result.historyIds.push(answer.action_history_id)
      onProgress(sent += chunk.length)
    }
  } catch (error) {
    result.error = error
  }
  return result
}

// --- one brand, two spellings -----------------------------------------------------------------------------------------------------

export type MergeOverride = { target: string; ticked: boolean }

/** A group with one most-used spelling starts ticked; a tie waits for the person to choose. */
export const mergeChoice = (group: ProductBrandDouble, override?: MergeOverride): MergeOverride =>
  override ?? { target: group.target ?? '', ticked: Boolean(group.target) }

/** What the ticked groups will do: the spellings to replace, the one to keep and how many products move. */
export function mergePlan(groups: ProductBrandDouble[], overrides: ReadonlyMap<number, MergeOverride>): Array<{ to: string; from: string[]; moved: number }> {
  return groups.flatMap((group, index) => {
    const { target, ticked } = mergeChoice(group, overrides.get(index))
    if (!ticked || !target) return []
    const others = group.spellings.filter((spelling) => spelling.value !== target)
    return [{ to: target, from: others.map((spelling) => spelling.value), moved: others.reduce((sum, spelling) => sum + spelling.count, 0) }]
  })
}
