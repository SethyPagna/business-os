// Cambodia has no daylight saving, so the business day (constants.ts BUSINESS_TIME_ZONE, Asia/Phnom_Penh) is the UTC day shifted by a fixed seven hours.
const BUSINESS_UTC_OFFSET_MS = 7 * 3_600_000
const DAY_MS = 86_400_000

export function businessDayKey(ms: number): string {
  return new Date(ms + BUSINESS_UTC_OFFSET_MS).toISOString().slice(0, 10)
}

/** From `ms` to one second past the next Cambodia midnight: one timer per day, not a poll. */
export function msUntilNextBusinessDay(ms: number): number {
  const sinceMidnight = (ms + BUSINESS_UTC_OFFSET_MS) % DAY_MS
  return DAY_MS - sinceMidnight + 1_000
}

/**
 * Remembers the business day the till last read the shift for. `check()` says whether the day moved since, and when it did it calls `onNewDay` ONCE
 * (the day is taken before the call), so every event that arrives after midnight (timer, focus, tab shown, page shown) costs one read in total.
 */
export function createBusinessDayWatch(now: () => number, onNewDay: () => void): { check(): boolean } {
  let last = businessDayKey(now())
  return {
    check() {
      const day = businessDayKey(now())
      if (day === last) return false
      last = day
      onNewDay()
      return true
    },
  }
}

type Listening = { addEventListener(type: string, listener: () => void): void; removeEventListener(type: string, listener: () => void): void }
export type BusinessDayEnvironment = {
  now: () => number
  win: Listening
  doc: Listening & { visibilityState?: string }
  setTimer: (callback: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}

/**
 * While the POS page is shown: re-check the day on showing the page, on window focus, on the tab becoming visible, and at the next Cambodia
 * midnight. A device that slept through midnight has no timer to wake it, so the focus and visibility events carry that case. Returns the cleanup.
 */
export function listenForBusinessDay(watch: { check(): boolean }, env: BusinessDayEnvironment): () => void {
  watch.check()
  const onFocus = () => { watch.check() }
  const onVisibility = () => { if (env.doc.visibilityState !== 'hidden') watch.check() }
  env.win.addEventListener('focus', onFocus)
  env.doc.addEventListener('visibilitychange', onVisibility)
  let handle: unknown
  const arm = () => {
    handle = env.setTimer(() => { watch.check(); arm() }, msUntilNextBusinessDay(env.now()))
  }
  arm()
  return () => {
    env.win.removeEventListener('focus', onFocus)
    env.doc.removeEventListener('visibilitychange', onVisibility)
    env.clearTimer(handle)
  }
}
