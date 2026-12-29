// The choices of a filter that allows several, kept as a list; an empty list is All. The Worker reads what picksParam sends in
// cloudflare/src/lib/filterPicks.ts (tests/filterPicks.test.ts runs both ends together).

/** Ticks or unticks one choice; the last one unticked leaves All. */
export function togglePick(picks: readonly string[], value: string): string[] {
  return picks.includes(value) ? picks.filter((pick) => pick !== value) : [...picks, value]
}

/**
 * The request value: nothing for All, the text itself for one choice, a JSON array for several (a name may hold a comma). One choice
 * that would be read as something else as plain text (`all`, a bracket in front, blanks around it) travels as an array too.
 */
export function picksParam(picks: readonly string[]): string | undefined {
  if (!picks.length) return undefined
  const [only] = picks
  const plain = picks.length === 1 && only !== '' && only !== 'all' && only === only.trim() && !only.startsWith('[')
  return plain ? only : JSON.stringify(picks)
}
