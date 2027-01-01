// "Open" on Review & Logs: the one task or count the Inventory Tasks board is asked to show, until its sheet is closed.
// The sheet there is where Approve asks everything it must.
// branchId: the record's own branch, so the board is shown where it is.
export type CountOpenRequest = { kind: 'task' | 'count'; id: string; branchId?: string }

let wanted: CountOpenRequest | null = null
const listeners = new Set<() => void>()

export function askCountOpen(request: CountOpenRequest): void {
  wanted = request
  for (const listener of [...listeners]) listener()
}

export function wantedCountOpen(): CountOpenRequest | null {
  return wanted
}

export function countOpenDone(): void {
  wanted = null
}

export function onCountOpenAsked(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
