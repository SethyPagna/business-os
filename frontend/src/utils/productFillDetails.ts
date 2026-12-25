// The choices behind Products -> Conflicts -> no brand / no category: what is ticked, what will be written and in what parts.
import type { ProductFillField, ProductFillItem, ProductMissingRow } from '../api/productWriteTransport.ts'

export const PRODUCT_FILL_CHUNK = 50

export type FillOverride = { value: string; ticked: boolean }

export const fillRows = (rows: ProductMissingRow[], field: ProductFillField): ProductMissingRow[] => rows.filter((row) => row.need.includes(field))

/** A suggested value starts filled in and ticked; without one the select is empty and unticked. */
export function fillChoice(row: ProductMissingRow, field: ProductFillField, override?: FillOverride): FillOverride {
  if (override) return override
  const value = row[field]?.value ?? ''
  return { value, ticked: Boolean(value) }
}

/** How sure the shown value is: the suggestion's source while it is still selected, else nothing. */
export function fillSure(row: ProductMissingRow, field: ProductFillField, value: string): 'start' | 'learned' | '' {
  const suggestion = row[field]
  return suggestion && suggestion.value === value ? suggestion.source : ''
}

export function fillItems(rows: ProductMissingRow[], field: ProductFillField, overrides: ReadonlyMap<number, FillOverride>): ProductFillItem[] {
  return fillRows(rows, field).flatMap((row) => {
    const { value, ticked } = fillChoice(row, field, overrides.get(row.id))
    return ticked && value ? [{ id: row.id, updated_at: row.updated_at, [field]: value }] : []
  })
}

export function fillCounts(items: ProductFillItem[], field: ProductFillField): Array<{ value: string; count: number }> {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item[field]!, (counts.get(item[field]!) ?? 0) + 1)
  return [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
}

export function fillChunks<T>(items: T[], size = PRODUCT_FILL_CHUNK): T[][] {
  const chunks: T[][] = []
  for (let at = 0; at < items.length; at += size) chunks.push(items.slice(at, at + size))
  return chunks
}
