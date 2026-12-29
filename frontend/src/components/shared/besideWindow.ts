import { useContext, useEffect, useRef } from 'react'
import { useApp } from '../../app/AppContextCore.tsx'
import { useRoomBeside } from '../../utils/useViewport.ts'
import { PageSlotId } from './pageActivity.ts'

/** The rows of tabs that change what the page shows; the "..." button only opens its list. */
const SECTION_TABS = '.hub-section-pills button:not([aria-haspopup]), .section-switcher button:not([aria-haspopup]), [data-sub-sections] button:not([aria-haspopup])'

/** A dialog the page opened while a window stands beside it. It lies above the window, so it answers the keyboard first. */
export function pageDialogOpen(): boolean {
  return Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal-viewport-safe'))
    .some((node) => !node.closest('.window-beside') && !node.querySelector('.window-beside') && node.getClientRects().length > 0)
}

/**
 * A window beside its list (styles/main.css, .window-beside) leaves the page usable, and a page that is left stays mounted.
 * So the window closes when its page or its section is left; otherwise it would stand over the next one.
 * Typed work (`held`) keeps it: there a press on the page asks first.
 * True while the page is free: then the window is not modal, so it takes no focus and leaves the scanner to the page.
 */
export function useBesideWindow(enabled: boolean, held: boolean, close: () => void): boolean {
  const slot = useContext(PageSlotId)
  const { page } = useApp() as { page?: string }
  const room = useRoomBeside()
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

  return enabled && !held && room
}
