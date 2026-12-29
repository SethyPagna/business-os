import { useContext, useEffect, useRef } from 'react'
import { useApp } from '../../app/AppContextCore.tsx'
import { PageSlotId } from './pageActivity.ts'

/** The rows of tabs that change what the page shows; the "..." button only opens its list. */
const SECTION_TABS = '.hub-section-pills button:not([aria-haspopup]), .section-switcher button:not([aria-haspopup]), [data-sub-sections] button:not([aria-haspopup])'

/**
 * A window beside its list (styles/main.css, .window-beside) leaves the page usable, and a page that is left stays mounted.
 * So the window closes when its page or its section is left; otherwise it would stand over the next one.
 * Typed work (`held`) keeps it: there a press on the page asks first.
 */
export function useBesideWindow(enabled: boolean, held: boolean, close: () => void): void {
  const slot = useContext(PageSlotId)
  const { page } = useApp() as { page?: string }
  // A window can be opened for a page that is only about to be shown.
  const shown = useRef(false)
  const latest = useRef({ held, close })
  latest.current = { held, close }

  useEffect(() => {
    if (!enabled || !slot) return
    if (page === slot) shown.current = true
    else if (shown.current && !latest.current.held) latest.current.close()
  }, [enabled, page, slot])

  useEffect(() => {
    if (!enabled) return undefined
    const onClick = (event: Event) => {
      if (!latest.current.held && event.target instanceof Element && event.target.closest(SECTION_TABS)
        && !event.target.closest('.window-beside')) latest.current.close()
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [enabled])
}
