// The staff app scrolls inside its pages, never the document. After the on-screen keyboard closes, iPadOS can leave the
// document pushed up by the height of the status bar: the fixed top bar then covers the first row of the page.
// This puts it back once things are quiet. While somebody types, iOS moves the document on purpose, so it waits.

/** Shorter than any on-screen keyboard, taller than a browser bar or an accessory row. */
const KEYBOARD_MIN_PX = 120
const QUIET_MS = 200

function typing(host: Window): boolean {
  const active = host.document.activeElement as HTMLElement | null
  if (active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))) return true
  const viewport = host.visualViewport
  return !!viewport && host.innerHeight - viewport.height * viewport.scale >= KEYBOARD_MIN_PX
}

export function keepDocumentAtTop(host: Window): () => void {
  let timer = 0
  const putBack = () => {
    timer = 0
    // Zoomed in (a Safari tab): there the scroll position is the part the person looks at.
    if ((host.visualViewport?.scale ?? 1) > 1.01) return
    // Without the shell (sign-in, error screen) the document is what scrolls.
    if ((host.scrollY > 0 || (host.visualViewport?.offsetTop ?? 0) > 0) && host.document.getElementById('app-root') && !typing(host)) host.scrollTo(0, 0)
  }
  const later = () => {
    if (timer) host.clearTimeout(timer)
    timer = host.setTimeout(putBack, QUIET_MS)
  }
  const viewport = host.visualViewport
  host.addEventListener('scroll', later, { passive: true })
  host.addEventListener('focusout', later)
  viewport?.addEventListener('resize', later)
  viewport?.addEventListener('scroll', later)
  later()
  return () => {
    if (timer) host.clearTimeout(timer)
    host.removeEventListener('scroll', later)
    host.removeEventListener('focusout', later)
    viewport?.removeEventListener('resize', later)
    viewport?.removeEventListener('scroll', later)
  }
}
