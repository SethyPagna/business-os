import { useEffect, useState } from 'react'

// One shared "are we on a small/compact screen" signal for JS-level
// branching, matching the Tailwind `md:` breakpoint (768px) already used
// throughout this app's CSS. Before this hook existed, every component that
// needed the answer in JS (not just CSS) read `window.innerWidth` ad hoc
// (App.tsx, CatalogPage.tsx, AppSelect.tsx, ...) -- there was no reusable
// version (Gate 1 audit, Area 5). Built for the mobile three-layer hub
// navigation (components/shared/HubSectionNav.tsx), but generic enough for
// any component that needs to branch on viewport size in JS.
const COMPACT_MEDIA_QUERY = '(max-width: 767px)'
// From this width a page may put its controls at one side of the report they make (owner, 24 Dec).
const WIDE_MEDIA_QUERY = '(min-width: 1280px)'
// From this width the details of a row stand beside the list (styles/main.css, .window-beside).
const BESIDE_MEDIA_QUERY = '(min-width: 1024px)'

function readMatches(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(query).matches
}

function useMediaQuery(query: string): boolean {
  // SSR-safe: readMatches() returns false when window/matchMedia are
  // unavailable (no layout thrash guess, no window.innerWidth read before
  // hydration) -- the effect below reconciles to the real value on mount.
  const [matches, setMatches] = useState(() => readMatches(query))

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(query)
    const onChange = (): void => setMatches(mql.matches)
    onChange()
    // Modern addEventListener path; Safari < 14's MediaQueryList only has
    // the older addListener/removeListener pair.
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange)
      return () => mql.removeEventListener('change', onChange)
    }
    mql.addListener(onChange)
    return () => mql.removeListener(onChange)
  }, [query])

  return matches
}

export function useIsCompactViewport(): boolean {
  return useMediaQuery(COMPACT_MEDIA_QUERY)
}

export function useIsWideViewport(): boolean {
  return useMediaQuery(WIDE_MEDIA_QUERY)
}

export function useRoomBeside(): boolean {
  return useMediaQuery(BESIDE_MEDIA_QUERY)
}
