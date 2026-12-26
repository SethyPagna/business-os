/** The list's groupings (design: grouped Inventory Check list). The client asks for one only when the answer advertised `capabilities.groupings`. */
export type GroupBy = 'checked' | 'category'
/** What the Group by choice holds: '' is the default (last checked date), 'none' the ungrouped name order. */
export type GroupChoice = '' | GroupBy | 'none'
export type GroupSummary = { key: string; label: string | null; families: number; products: number; continued_before: boolean; continues_after: boolean }
export type Grouping = { by: GroupBy; unit: 'family'; groups: GroupSummary[] }

/** One id per group, across page changes: the group keys repeat between a date grouping and a category grouping. */
export const collapseId = (by: GroupBy, key: string): string => `${by}:${key}`

/** The grouping to send with every list read outside a count session, from the first request: the choice, defaulting to the last checked date. Category only while the last answer offered it (or none has answered yet). Null: the person chose the name order. */
export function groupToAsk(choice: GroupChoice | undefined, offered: readonly string[] | null | undefined): GroupBy | null {
  if (choice === 'none') return null
  if (choice === 'category' && (!offered?.length || offered.includes('category'))) return 'category'
  return 'checked'
}

/** The rows of the groups that are open: what the page-wide "matches stock" acts on. */
export function inOpenGroups<T extends { group_key?: string }>(products: readonly T[], grouping: Grouping | undefined, collapsed: ReadonlySet<string>): T[] {
  if (!grouping || !collapsed.size) return [...products]
  return products.filter(product => !collapsed.has(collapseId(grouping.by, String(product.group_key ?? ''))))
}

/** The same read, asking for a grouping: the grouping defines the order, so the sort is not sent (the server refuses both). */
export function groupedParams<T extends Record<string, unknown>>(params: T, by: GroupBy): Omit<T, 'sortBy' | 'sortDirection'> & { groupBy: GroupBy } {
  const { sortBy: _sortBy, sortDirection: _sortDirection, ...rest } = params
  return { ...rest, groupBy: by }
}

/** The one blue of a row (or a per-date entry) that holds something a person did: a soft see-through tint in both themes. */
export const UNSAVED_ROW_CLASS = 'bg-sky-500/10 dark:bg-sky-400/10'

export type RowActions = {
  drafts: Readonly<Record<string, unknown>>
  /** The viewer is counting here. Off in Issue mode, where `picks` says the typed counts are only hidden. */
  selecting: boolean
  picks?: ReadonlySet<number>
  /** Products a direct Set changed in this visit; emptied when the list is read again. */
  changedHere?: ReadonlySet<number>
  rowRefusals?: Readonly<Record<string, string>>
}

/** Does this row hold an action (owner, 24 Dec)? A typed or dated count, a note, stock moved, a refusal, an Issue tick, or a Set just written. The group heading's cue counts exactly these rows. */
export function rowHoldsAction(product: { id: string | number; checkable?: boolean; is_group?: boolean }, { drafts, selecting, picks, changedHere, rowRefusals }: RowActions): boolean {
  if (product.checkable === false || product.is_group) return false
  const id = String(product.id)
  return (!!drafts[id] && (selecting || !!picks)) || !!picks?.has(Number(product.id)) || !!changedHere?.has(Number(product.id)) || !!rowRefusals?.[id]
}
