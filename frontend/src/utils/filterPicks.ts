// The choices of a filter that allows several, kept as a list; an empty list is All. The Worker reads what picksParam sends in
// cloudflare/src/lib/filterPicks.ts (tests/filterPicks.test.ts runs both ends together).

/** Ticks or unticks one choice; the last one unticked leaves All. */
export function togglePick(picks: readonly string[], value: string): string[] {
  return picks.includes(value) ? picks.filter((pick) => pick !== value) : [...picks, value]
}

/** The request value: nothing for All, the text itself for one choice, a JSON array for several (a name may hold a comma). */
export function picksParam(picks: readonly string[]): string | undefined {
  if (!picks.length) return undefined
  return picks.length === 1 && !picks[0].startsWith('[') ? picks[0] : JSON.stringify(picks)
}
