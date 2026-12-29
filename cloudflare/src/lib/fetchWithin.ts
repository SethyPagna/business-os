// A call to somebody else's server that gives up after `ms`, answer included.
// Without a limit a silent server keeps a person waiting until the browser
// gives up, and nobody can tell whether the work was done.
export function fetchWithin(ms: number, input: string | URL, init: RequestInit = {}): Promise<Response> {
  return fetch(input, { ...init, signal: AbortSignal.timeout(ms) })
}

/** True when a call ended because of its limit, not because of an answer or a broken line. */
export function isTimeLimitError(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name
  return name === 'TimeoutError' || name === 'AbortError'
}
