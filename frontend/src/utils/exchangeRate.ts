// The two exchange rates Settings writes. The Worker refuses the same values (routes/settings.ts).
export const RATE_KEYS = ['exchange_rate', 'change_exchange_rate'] as const
export type RateKey = typeof RATE_KEYS[number]

/** A whole number of riel above 0. The change rate may be left empty: the main rate is then used. */
export function rateValid(key: RateKey, value: unknown): boolean {
  const text = String(value ?? '').trim()
  if (!text) return key === 'change_exchange_rate'
  return /^\d+(\.0+)?$/.test(text) && Number(text) > 0
}

/** The changed rates that are more than a fifth away from the present one: a digit missed or added. */
export function rateJumps(changed: Record<string, unknown>, present: Record<string, unknown>): Array<{ from: number; to: number }> {
  return RATE_KEYS.filter((key) => key in changed).flatMap((key) => {
    const to = Number(changed[key]) || 0
    const from = Number(present[key]) || Number(present.exchange_rate) || 0
    return from > 0 && to > 0 && Math.abs(to - from) > from * 0.2 ? [{ from, to }] : []
  })
}
