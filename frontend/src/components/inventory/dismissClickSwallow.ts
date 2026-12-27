const SECOND_TAP_MS = 400

/**
 * The second tap of a double tap on a question's button lands on whatever is under it once the question has gone (a row, or a button of the count window). For a moment a new press does nothing.
 * Window capture, so it is ahead of the menus' document listeners as well as the controls.
 * With `only` selectors, just presses inside what they name: after a button that goes on to ask a question, the question has to stay pressable.
 */
export function swallowSecondTap(...only: string[]) {
  const events = ['pointerdown', 'touchstart', 'mousedown', 'mouseup', 'click'] as const
  const eat = (event: Event) => {
    if (only.length && !only.some((selector) => (event.target as Element | null)?.closest?.(selector))) return
    event.stopPropagation()
    if (event.cancelable) event.preventDefault()
  }
  for (const name of events) window.addEventListener(name, eat, { capture: true, passive: false })
  window.setTimeout(() => { for (const name of events) window.removeEventListener(name, eat, true) }, SECOND_TAP_MS)
}
