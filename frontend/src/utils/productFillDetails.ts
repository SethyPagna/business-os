// The choices behind Products -> Conflicts -> no brand / no category: what is ticked, what will be written and in what parts.
import type { ProductBrandDouble, ProductFillField, ProductFillItem, ProductMissingRow } from '../api/productWriteTransport.ts'

export const PRODUCT_FILL_CHUNK = 50

export type FillOverride = { value: string; ticked: boolean }

export const fillRows = (rows: ProductMissingRow[], field: ProductFillField): ProductMissingRow[] => rows.filter((row) => row.need.includes(field))

/** A suggested value starts filled in and ticked; without one the select is empty and unticked. */
export function fillChoice(row: ProductMissingRow, field: ProductFillField, override?: FillOverride): FillOverride {
  if (override) return override
  const value = row[field]?.value ?? ''
  return { value, ticked: Boolean(value) }
}

/** What typing in a row's box means: a name from the list is chosen and ticked, anything else is unfinished text and never filled in.
 * A space at the end is unfinished too, so a longer name that begins with a shorter one can be typed. */
export function fillTyped(options: readonly string[], text: string): FillOverride {
  const typed = text.trimStart().toLowerCase()
  const option = typed ? options.find((item) => item === text) ?? options.find((item) => item.toLowerCase() === typed) : undefined
  return option ? { value: option, ticked: true } : { value: text, ticked: false }
}

/** When the box is left, a space at its end is no longer "still typing". Text without one is the person's choice and stays as it is. */
export function fillBlurred(options: readonly string[], current: FillOverride | undefined): FillOverride | undefined {
  if (!current || current.value === current.value.trim()) return current
  const trimmed = fillTyped(options, current.value.trim())
  return trimmed.ticked ? trimmed : current
}

/** How sure the shown value is: the suggestion's source while it is still selected, else nothing. */
export function fillSure(row: ProductMissingRow, field: ProductFillField, value: string): 'start' | 'learned' | '' {
  const suggestion = row[field]
  return suggestion && suggestion.value === value ? suggestion.source : ''
}

/** The ticked rows, each with a name that is still on the list: one that was merged away meanwhile is not written back. */
export function fillItems(rows: ProductMissingRow[], field: ProductFillField, overrides: ReadonlyMap<number, FillOverride>, options: readonly string[]): ProductFillItem[] {
  return fillRows(rows, field).flatMap((row) => {
    const { value, ticked } = fillChoice(row, field, overrides.get(row.id))
    return ticked && options.includes(value) ? [{ id: row.id, updated_at: row.updated_at, [field]: value }] : []
  })
}

export function fillCounts(items: ProductFillItem[], field: ProductFillField): Array<{ value: string; count: number }> {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item[field]!, (counts.get(item[field]!) ?? 0) + 1)
  return [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
}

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

export function fillChunks<T>(items: T[], size = PRODUCT_FILL_CHUNK): T[][] {
  const chunks: T[][] = []
  for (let at = 0; at < items.length; at += size) chunks.push(items.slice(at, at + size))
  return chunks
}
