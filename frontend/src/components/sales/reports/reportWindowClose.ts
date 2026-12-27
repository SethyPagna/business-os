// What may close a report window. The kit Fold asks to close on any press outside its panel, on Escape and on
// Back, and it asks for the things drawn above it too (a row's detail, a menu, an export preview), which would
// close the report under them.
export interface ReportWindowContext {
  /** The app's root: a press on the page behind lands inside it, everything drawn above the window does not. */
  appRoot: { contains(target: unknown): boolean } | null
  panel: { parentElement?: unknown } | null
  layerAbove: boolean
  historyState: unknown
}

export function reportWindowShouldClose(event: { type: string; target?: unknown } | undefined, context: ReportWindowContext): boolean {
  if (!event) return true
  if (event.type === 'mousedown' || event.type === 'touchstart') {
    return event.target === context.panel?.parentElement || !!context.appRoot?.contains(event.target)
  }
  if (event.type === 'keydown') return !context.layerAbove
  // Back from a layer above lands on the window's own history entry, so the window stays.
  if (event.type === 'popstate') return !(context.historyState as { __businessOsFold?: boolean } | null)?.__businessOsFold
  return true
}
