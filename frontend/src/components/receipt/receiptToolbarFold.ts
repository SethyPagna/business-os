import { useEffect, useLayoutEffect, useRef, useState } from 'react'

// The receipt window's one row folds by the room it really has: the till window is narrower than the screen.
// 0: everything. 1: PDF and Return go to More. 2: as 1, icons and short language codes. 3: the language too.
export type ReceiptToolbarLevel = 0 | 1 | 2 | 3

/** Below this row width it is a phone, and a phone keeps the language in More. */
export const RECEIPT_TOOLBAR_PHONE_BELOW = 420

/** `needed[level]` is the measured one-row width of that level; a level not yet measured is tried. */
export function pickReceiptToolbarLevel(width: number, needed: ReadonlyArray<number | undefined>): ReceiptToolbarLevel {
  if (width < RECEIPT_TOOLBAR_PHONE_BELOW) return 3
  for (const level of [0, 1, 2] as const) {
    const need = needed[level]
    if (need === undefined || need <= width) return level
  }
  return 3
}

function oneRowWidth(row: HTMLElement): number {
  const style = window.getComputedStyle(row)
  const children = Array.from(row.children) as HTMLElement[]
  return children.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0)
    + (parseFloat(style.columnGap) || 0) * Math.max(0, children.length - 1)
    + (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
}

/** `contentKey` names everything that changes a control's width: the words and which controls exist. */
export function useReceiptToolbarLevel(contentKey: string) {
  const rowRef = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(Number.POSITIVE_INFINITY)
  // Kept only to measure again when the row grows a second line without changing width.
  const [, setHeight] = useState(0)
  const [fontLoads, setFontLoads] = useState(0)
  const [measured, setMeasured] = useState<{ key: string; needed: number[] }>({ key: '', needed: [] })
  const key = `${contentKey}|${fontLoads}`
  const needed = measured.key === key ? measured.needed : []
  const level = pickReceiptToolbarLevel(width, needed)

  useEffect(() => {
    const fonts = typeof document === 'undefined' ? undefined : document.fonts
    if (!fonts?.addEventListener) return undefined
    const remeasure = () => setFontLoads((count) => count + 1)
    fonts.addEventListener('loadingdone', remeasure)
    return () => fonts.removeEventListener('loadingdone', remeasure)
  }, [])

  // Before paint, so a level that does not fit is never seen.
  useLayoutEffect(() => {
    const row = rowRef.current
    if (!row) return undefined
    const read = () => { setWidth(row.clientWidth); setHeight(row.clientHeight) }
    read()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(read)
    observer.observe(row)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    const row = rowRef.current
    if (!row) return
    // Rounded up: a fraction of a pixel too wide already wraps. The hair off keeps an exact fit.
    const need = Math.ceil(oneRowWidth(row) - 0.02)
    if (needed[level] === need) return
    const next = [...needed]
    next[level] = need
    setMeasured({ key, needed: next })
  })

  return { rowRef, level }
}
