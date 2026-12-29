// A list filter that allows several choices. A page sends one choice as plain text, as it always did, and several as a JSON array.
// Ids and fixed words may also arrive as a comma list; a free name may hold a comma, so it never does.

/** More choices than this is an error, never a silent cut. */
export const FILTER_PICKS_MAX = 50

function jsonArray(text: string): unknown[] | null {
  if (!text.startsWith('[')) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

// Something was sent but it holds no value (`,`, `[]`, `[""]`): one blank choice is kept, so the answer is "nothing found" and not "everything".
function tidy(values: string[]): string[] {
  const picks = [...new Set(values.filter((value) => value.trim()))]
  if (picks.length > FILTER_PICKS_MAX) throw new RangeError(`Choose at most ${FILTER_PICKS_MAX} filter values.`)
  return picks.length ? picks : ['']
}

/** Ids and fixed words: `3`, `1,3` or `["1","3"]`. Empty = no filter. Throws RangeError above the limit. */
export function filterWords(raw: unknown): string[] {
  const text = String(raw ?? '').trim()
  if (!text) return []
  const words = (jsonArray(text) ?? text.split(',')).map((value) => String(value ?? '').trim())
  if (!words.includes('all')) return tidy(words)
  const others = words.filter((word) => word !== 'all' && word)
  return others.length ? tidy(others) : []
}

/**
 * Free names, exactly as they are stored: `Smith, John` is one name, `["Smith, John","Dara"]` is two. Only an array of texts is read
 * as several, so a name like `[2026]` stays a name. Empty or a plain `all` = no filter. Throws RangeError above the limit.
 */
export function filterNames(raw: unknown): string[] {
  const text = String(raw ?? '').trim()
  if (!text || text === 'all') return []
  const several = jsonArray(text)
  return several && several.every((value) => typeof value === 'string') ? tidy(several as string[]) : [text]
}

/** Ids: null when no choice was sent (no filter); an empty list when nothing sent is an id, which `anyOfSql` turns into "no row", never into All. */
export function filterIds(raw: unknown): number[] | null {
  const words = filterWords(raw)
  if (!words.length) return null
  return words.filter((word) => /^\d+$/.test(word)).map(Number).filter((id) => Number.isSafeInteger(id))
}

/**
 * The rows whose column is one of the picks; fills `params`. One pick is a plain equality; several are ONE bound JSON value, so no number of
 * picks reaches the limit of bound values per statement. No pick matches no row. Bind ids as numbers when the column carries a unary plus:
 * without the column's affinity the text '1' does not equal the number 1.
 */
export function anyOfSql(column: string, key: string, picks: ReadonlyArray<string | number>, params: Record<string, unknown>): string {
  if (!picks.length) return '1 = 0'
  params[key] = picks.length === 1 ? picks[0] : JSON.stringify(picks)
  return picks.length === 1 ? `${column} = @${key}` : `${column} IN (SELECT value FROM json_each(@${key}))`
}

/** Fixed words that each stand for a condition (`unspecified` for an empty gender). A word without a condition matches no row, never every row. */
export function anyCaseSql(picks: readonly string[], conditions: Readonly<Record<string, string>>): string {
  const known = picks.filter((pick) => Object.hasOwn(conditions, pick)).map((pick) => `(${conditions[pick]})`)
  return known.length ? `(${known.join(' OR ')})` : '1 = 0'
}
