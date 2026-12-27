import { useLayoutEffect, type RefObject } from 'react'

/**
 * Locks everything inside an element (no press, no focus, no keyboard) while `on`; with `refocus` the element takes the focus when it opens again.
 * Written on the element: React 18 drops an `inert={true}` prop without a word, and the area stays live.
 */
export function useInert(ref: RefObject<HTMLElement | null>, on: boolean, refocus = false): void {
  useLayoutEffect(() => {
    const element = ref.current
    if (!on || !element) return undefined
    element.setAttribute('inert', '')
    return () => {
      element.removeAttribute('inert')
      if (refocus && element.isConnected) element.focus({ preventScroll: true })
    }
  }, [on, ref, refocus])
}
