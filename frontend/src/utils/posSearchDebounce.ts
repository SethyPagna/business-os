// The till's typed search waits for a pause before it asks the server (each request reads the whole matched list); a scanned code arrives as one burst and is searched at once.
export const POS_SEARCH_DEBOUNCE_MS = 350

export function posSearchDebounceMs(search: string, pendingScan: string | null): number {
  return pendingScan !== null && pendingScan === search ? 0 : POS_SEARCH_DEBOUNCE_MS
}
