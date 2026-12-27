// A list filter that allows several choices. A page sends one choice as plain text, as it always did, and several as a JSON array.
// Ids and fixed words may also arrive as a comma list; a free name may hold a comma, so it never does.

/** More choices than this is an error, never a silent cut (D1 also limits bound values to 100 a statement). */
export const FILTER_PICKS_MAX = 50

function jsonTexts(text: string): string[] | null {
  if (!text.startsWith('[')) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? parsed.map((value) => String(value ?? '')) : null
  } catch {
    return null
  }
}

function tidy(values: string[]): string[] {
  const picks = [...new Set(values.map((value) => value.trim()).filter(Boolean))]
  if (picks.length > FILTER_PICKS_MAX) throw new RangeError(`Choose at most ${FILTER_PICKS_MAX} filter values.`)
  return picks
}

/** Ids and fixed words: `3`, `1,3` or `["1","3"]`. Empty = no filter. Throws RangeError above the limit. */
export function filterWords(raw: unknown): string[] {
  const text = String(raw ?? '').trim()
  return tidy(jsonTexts(text) ?? text.split(',')).filter((value) => value !== 'all')
}

/** Free names: `Smith, John` is one name, `["Smith, John","Dara"]` is two. Empty = no filter. Throws RangeError above the limit. */
export function filterNames(raw: unknown): string[] {
  const text = String(raw ?? '').trim()
  return jsonTexts(text) ? tidy(jsonTexts(text) as string[]) : tidy([text]).filter((value) => value !== 'all')
}

/** `column = @key` for one choice, `column IN (@key0, @key1)` for several; fills `params`. */
export function anyOfSql(column: string, key: string, picks: ReadonlyArray<string | number>, params: Record<string, unknown>): string {
  if (picks.length === 1) {
    params[key] = picks[0]
    return `${column} = @${key}`
  }
  picks.forEach((pick, index) => { params[`${key}${index}`] = pick })
  return `${column} IN (${picks.map((_, index) => `@${key}${index}`).join(', ')})`
}
