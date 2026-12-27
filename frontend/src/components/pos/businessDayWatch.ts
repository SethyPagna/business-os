// Cambodia has no daylight saving, so the business day (constants.ts BUSINESS_TIME_ZONE, Asia/Phnom_Penh) is the UTC day shifted by a fixed seven hours.
const BUSINESS_UTC_OFFSET_MS = 7 * 3_600_000
const DAY_MS = 86_400_000

export function businessDayKey(ms: number): string {
  return new Date(ms + BUSINESS_UTC_OFFSET_MS).toISOString().slice(0, 10)
}

const MIDNIGHT_MARGIN_MS = 60_000
const RETRY_DELAY_MS = 5 * 60_000
const RETRIES_PER_DAY = 3

/** From `ms` to one minute past the next Cambodia midnight (a device clock a little ahead of the Worker's still gets the new day): one timer per day, not a poll. */
export function msUntilNextBusinessDay(ms: number): number {
  const sinceMidnight = (ms + BUSINESS_UTC_OFFSET_MS) % DAY_MS
  return DAY_MS - sinceMidnight + MIDNIGHT_MARGIN_MS
}

/** What one read of the shift said: did it succeed, and the business date of the row it returned (null when there is no row for today). */
export type ShiftDayRead = { ok: boolean; businessDate: string | null }

/** A read counts for `day` only when it succeeded and does not answer with an earlier day's row (the Worker's clock behind the device's). */
export function readShowsDay(read: ShiftDayRead, day: string): boolean {
  return read.ok && (read.businessDate == null || read.businessDate >= day)
}

/**
 * Remembers the business day the till last read the shift for. `check()` starts the read when the day moved since, and returns its outcome (true: the
 * day is handled), or null when it started nothing (same day, or a read is already running). The day counts as handled only after a read that
 * `read` reports as successful and showing the new day, so a failed or stale read leaves it unhandled and the next event reads again. At most one read runs.
 */
export function createBusinessDayWatch(now: () => number, read: (day: string) => Promise<boolean>): { check(): Promise<boolean> | null } {
  let last = businessDayKey(now())
  let running = false
  return {
    check() {
      const day = businessDayKey(now())
      if (day === last || running) return null
      running = true
      return read(day).catch(() => false).then((handled) => {
        running = false
        if (handled) last = day
        return handled
      })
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
export function listenForBusinessDay(watch: { check(): Promise<boolean> | null }, env: BusinessDayEnvironment): () => void {
  let stopped = false
  let retryHandle: unknown
  let retryDay = ''
  let retries = 0
  const check = () => {
    const outcome = watch.check()
    if (!outcome) return
    void outcome.then((handled) => {
      if (handled && retryHandle !== undefined) { env.clearTimer(retryHandle); retryHandle = undefined }
      if (handled || stopped) return
      const day = businessDayKey(env.now())
      if (day !== retryDay) { retryDay = day; retries = 0 }
      if (retries >= RETRIES_PER_DAY) return
      retries += 1
      if (retryHandle !== undefined) env.clearTimer(retryHandle)
      retryHandle = env.setTimer(() => { retryHandle = undefined; check() }, RETRY_DELAY_MS)
    })
  }
  check()
  const onFocus = () => { check() }
  const onVisibility = () => { if (env.doc.visibilityState !== 'hidden') check() }
  env.win.addEventListener('focus', onFocus)
  env.doc.addEventListener('visibilitychange', onVisibility)
  let handle: unknown
  const arm = () => {
    handle = env.setTimer(() => { check(); arm() }, msUntilNextBusinessDay(env.now()))
  }
  arm()
  return () => {
    stopped = true
    env.win.removeEventListener('focus', onFocus)
    env.doc.removeEventListener('visibilitychange', onVisibility)
    env.clearTimer(handle)
    if (retryHandle !== undefined) env.clearTimer(retryHandle)
  }
}

type DayRange = { startDate: string; endDate: string; startTime: string; endTime: string }

/** A page left open over midnight: a range still on the old "today" moves to the new day; a range the person picked stays, today's date typed too. */
export function followToday<R extends DayRange>(setRange: (update: (current: R) => R) => void, today: () => R, env: BusinessDayEnvironment, chosen: () => boolean = () => false): () => void {
  const same = (a: R, b: R) => a.startDate === b.startDate && a.endDate === b.endDate && a.startTime === b.startTime && a.endTime === b.endTime
  let shown = today()
  return listenForBusinessDay(createBusinessDayWatch(env.now, async () => {
    const before = shown
    const after = today()
    shown = after
    setRange((current) => (!chosen() && same(current, before) ? after : current))
    return true
  }), env)
}
