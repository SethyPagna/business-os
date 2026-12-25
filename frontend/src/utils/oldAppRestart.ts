// The restart from the "Old app. Not saved." bar. Only the staff app imports this, so the storefront does not carry it.
import { optionalAppOperation, restartIntoLatestApp, type RestartAppResult } from './appUpdate.ts'
import { hasDirtyWork } from './dirtyWork.ts'
import { flushPendingWorkDrafts } from './workDrafts.ts'

// 'unreachable': no answer at all. 'unavailable': the server answered, but not ok.
export type ServerProblem = 'unreachable' | 'unavailable'
export type OldAppRestartResult = RestartAppResult | ServerProblem

// sw.js never answers /health from a cache. A sign-in redirect is still an answer from the server.
async function serverProblem(): Promise<ServerProblem | null> {
  const response = await optionalAppOperation(() => fetch('/health', { cache: 'no-store', credentials: 'include', redirect: 'manual' }))
  if (!response) return 'unreachable'
  return response.ok || response.type === 'opaqueredirect' ? null : 'unavailable'
}

// sw.js answers a plain reload with the saved copy of the old app; the __bos_reload mark makes it ask the network first.
function loadFromNetwork(): void {
  // The leave-page guard would ask a second time. The silencer is taken back if the page does not leave,
  // so a later, real prompt still shows.
  const silence = (event: Event) => event.stopImmediatePropagation()
  const restore = () => { window.removeEventListener('beforeunload', silence, true); window.removeEventListener('pageshow', restore) }
  window.addEventListener('beforeunload', silence, { capture: true, once: true })
  window.addEventListener('pageshow', restore)
  window.setTimeout(restore, 4000)
  const url = new URL(window.location.href)
  url.searchParams.set('__bos_reload', String(Date.now()))
  window.location.replace(url.toString())
}

// While the question is open, Escape is its "no" and nothing else's. window hears a key before document, and this listener is added when the
// shell mounts, so it is also ahead of the stock session's own window listener.
export function escapeAnswersOnly(target: Window, isOpen: () => boolean, answerNo: () => void): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !isOpen()) return
    event.preventDefault()
    event.stopImmediatePropagation()
    answerNo()
  }
  target.addEventListener('keydown', onKeyDown, true)
  return () => target.removeEventListener('keydown', onKeyDown, true)
}

// Focus goes back to the button only when nobody has it: the server check can take seconds, and someone may be typing again.
export function focusIfFree(button: HTMLElement | null): void {
  const active = document.activeElement
  if (!active || active === document.body || active === button) button?.focus()
}

// An app too old to save cannot follow "save it first", so unsaved work gets one question instead.
// Most windows register no dirty work, so an open one is asked about as well.
// windowOpen is read each time it matters: a window can be opened while the update check runs.
export async function restartAskingOnce(askToLoseWork: () => Promise<boolean>, windowOpen: () => boolean = () => false): Promise<OldAppRestartResult> {
  if (!windowOpen() && !hasDirtyWork()) {
    const result = await restartIntoLatestApp({ quiet: true, openWork: windowOpen })
    if (result !== 'blocked' || !(windowOpen() || hasDirtyWork())) return result
  }
  flushPendingWorkDrafts()
  const before = await serverProblem()
  if (before) return before
  if (!(await askToLoseWork())) return 'blocked'
  // The question can stand for minutes, so ask the server again before anything is discarded.
  const after = await serverProblem()
  if (after) return after
  return restartIntoLatestApp({ discardUnsaved: true, reload: loadFromNetwork })
}
