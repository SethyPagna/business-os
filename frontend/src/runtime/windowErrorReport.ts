import { oncePerTab } from './tabReports.ts'

// Errors nobody catches: a button press that throws, a promise nobody waits for. Without this only errors while drawing are
// reported (RootErrorBoundary.tsx), so a button that does nothing leaves no trace.

// A lost connection, a stopped request, a script of somebody else, and a browser's own remark are not faults of the page.
const NOT_A_FAULT = /^(script error|resizeobserver loop|failed to fetch|load failed|networkerror|network ?request failed|the network connection was lost|the internet connection appears to be offline|could not connect to the server|importing a module script failed|the operation was aborted|signal is aborted|the user aborted|cancelled$|java object is gone|can't find variable: _autofill)/i

/** The error to report, or null. An answer of our server (it has a status or a code) is a message for the person, not a crash. */
export function reportableWindowError(value: unknown, message = ''): Error | null {
  const thrown = (value && typeof value === 'object' ? value : {}) as { name?: unknown; message?: unknown; status?: unknown; code?: unknown }
  if (typeof thrown.status === 'number' || typeof thrown.code === 'string') return null
  if (thrown.name === 'AbortError' || thrown.name === 'TimeoutError') return null
  const text = String(thrown.message || (typeof value === 'string' ? value : '') || message).trim()
  if (!text || NOT_A_FAULT.test(text.replace(/^(uncaught )?(\w*error: )?/i, '')) || NOT_A_FAULT.test(text)) return null
  return value instanceof Error ? value : new Error(text)
}

// Injected by vite.config.ts.
declare const __FRONTEND_BUILD_REVISION__: string | undefined

/** Listens after the noise filters of index.tsx and web-api.ts, which stop what an extension or a browser bridge throws. */
export function installWindowErrorReport(target: Pick<Window, 'addEventListener'>, send: (error: Error) => void): void {
  // Counted for each version: what a new one breaks is told also by a tab that has told its five.
  const isNew = oncePerTab(target, `bos_window_errors_sent:${typeof __FRONTEND_BUILD_REVISION__ === 'undefined' ? '' : __FRONTEND_BUILD_REVISION__}`, 5)
  const tell = (error: Error | null) => { if (error && isNew(error.message.slice(0, 200))) send(error) }
  target.addEventListener('error', (event) => tell(reportableWindowError((event as ErrorEvent).error, (event as ErrorEvent).message)))
  target.addEventListener('unhandledrejection', (event) => tell(reportableWindowError((event as PromiseRejectionEvent).reason)))
}
