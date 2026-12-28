import { useLayoutEffect, useRef, type RefObject } from 'react'

/**
 * Locks everything inside an element (no press, no focus, no keyboard) while `on`. When it opens again the focus goes back to what had it inside, unless somebody
 * has it by then; with `refocus` the element itself takes it.
 * Written on the element: React 18 drops an `inert={true}` prop without a word, and the area stays live.
 */
export function useInert(ref: RefObject<HTMLElement | null>, on: boolean, refocus = false): void {
  // Read while drawing: once the sheet above is on the page, it may have taken the focus.
  const wasOn = useRef(false), had = useRef<Element | null>(null)
  if (on !== wasOn.current) {
    wasOn.current = on
    if (on) had.current = document.activeElement
  }
  useLayoutEffect(() => {
    const element = ref.current
    if (!on || !element) return undefined
    element.setAttribute('inert', '')
    return () => {
      element.removeAttribute('inert')
      if (!element.isConnected) return
      if (refocus) { element.focus({ preventScroll: true }); return }
      const back = had.current, active = document.activeElement
      if ((!active || active === document.body) && back instanceof HTMLElement && back.isConnected && element.contains(back)) back.focus({ preventScroll: true })
    }
  }, [on, ref, refocus])
}
