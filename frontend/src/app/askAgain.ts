/** Seconds between two tries: the first soon, then every five, after about a minute every fifteen. */
export const ASK_AGAIN_SECONDS = [1, 3, ...Array(12).fill(5), 15]

type Timers = { set: (run: () => void, ms: number) => unknown; clear: (timer: never) => void; visible: () => boolean }
const browser: Timers = { set: (run, ms) => window.setTimeout(run, ms), clear: (timer) => window.clearTimeout(timer), visible: () => document.visibilityState !== 'hidden' }

/** Asks until the caller stops it; one try at a time, none while nobody sees the page. */
export function askAgain(ask: () => Promise<unknown>, timers: Timers = browser): () => void {
  let stopped = false, tries = 0, timer: unknown
  const next = () => {
    if (stopped) return
    timer = timers.set(() => {
      if (!timers.visible()) return next()
      tries += 1
      void ask().catch(() => {}).then(next)
    }, ASK_AGAIN_SECONDS[Math.min(tries, ASK_AGAIN_SECONDS.length - 1)] * 1000)
  }
  next()
  return () => { stopped = true; timers.clear(timer as never) }
}
