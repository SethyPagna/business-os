import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

// Below this viewport width a row of choices keeps one line and folds what does not fit into "..."; a desktop keeps
// its scrolling and wrapping rows as they were.
export const RAIL_FOLD_QUERY = '(max-width: 1023.98px)'
export const RAIL_FOLDED_ATTR = 'data-folded'

/**
 * Which items stay in the row. All of them when they fit; otherwise the open choice (never hidden) plus as many from
 * the start as fit beside the "..." button.
 */
export function fitRailItems(widths: readonly number[], gap: number, available: number, selected: number, moreWidth: number): boolean[] {
  const total = widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, widths.length - 1)
  if (total <= available + 0.5) return widths.map(() => true)
  const shown = widths.map((_, index) => index === selected)
  let used = moreWidth + (selected >= 0 ? widths[selected] + gap : 0)
  for (let index = 0; index < widths.length; index += 1) {
    if (index === selected) continue
    used += widths[index] + gap
    if (used > available + 0.5) break
    shown[index] = true
  }
  return shown
}

export type FoldedItem = { label: string; checked?: boolean; disabled: boolean; element: HTMLButtonElement }

const isOpenChoice = (element: Element) => element.getAttribute('aria-pressed') === 'true' || element.getAttribute('aria-selected') === 'true'

/** True while the viewport is narrow enough for rows to fold. */
export function useRailFolds(): boolean {
  const read = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(RAIL_FOLD_QUERY).matches
  const [folds, setFolds] = useState(read)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const query = window.matchMedia(RAIL_FOLD_QUERY)
    const change = () => setFolds(query.matches)
    change()
    query.addEventListener?.('change', change)
    return () => query.removeEventListener?.('change', change)
  }, [])
  return folds
}

// A chip is a child of the row, or the only child of a plain wrapper the caller keeps a ref on.
function choiceOf(child: Element, itemClass: string): HTMLButtonElement | null {
  const button = child.tagName === 'BUTTON' ? child : child.childElementCount === 1 ? child.firstElementChild : null
  if (button?.tagName !== 'BUTTON' || (itemClass && !button.classList.contains(itemClass))) return null
  return button as HTMLButtonElement
}

/**
 * Folds the buttons of `rowRef` that match `itemClass` (or every button child when empty) into the list the caller
 * draws in `moreRef`. A child marked `data-rail-label` is the row's caption and stays. The buttons stay mounted and only hidden, so the list's row presses the real one: same handler,
 * same permission, same disabled state. A row holding anything else than such buttons is left alone.
 */
export function useRailFold(itemClass: string) {
  const rowRef = useRef<HTMLDivElement | null>(null)
  const moreRef = useRef<HTMLDivElement | null>(null)
  const folds = useRailFolds()
  const [hidden, setHidden] = useState<FoldedItem[]>([])
  const signature = useRef('')

  const fold = useCallback(() => {
    const row = rowRef.current
    if (!row || typeof row.querySelectorAll !== 'function') return
    const more = moreRef.current
    const all = (Array.from(row.children) as HTMLElement[]).filter((child) => child !== more)
    const captions = all.filter((child) => child.hasAttribute('data-rail-label'))
    const children = all.filter((child) => !captions.includes(child))
    const items = children.flatMap((child) => {
      const button = choiceOf(child, itemClass)
      return button ? [{ child, button }] : []
    })
    for (const item of items) item.child.removeAttribute(RAIL_FOLDED_ATTR)
    more?.removeAttribute(RAIL_FOLDED_ATTR)
    let folded: typeof items = []
    if (folds && more && items.length === children.length && items.length > 1 && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(row)
      const gap = parseFloat(style.columnGap) || 0
      const width = (element: Element) => element.getBoundingClientRect().width
      const available = row.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0)
        - captions.reduce((sum, caption) => sum + (width(caption) > 1 ? width(caption) + gap : 0), 0)
      if (available > 0) {
        const shown = fitRailItems(
          items.map((item) => width(item.child)),
          gap,
          available,
          items.findIndex((item) => isOpenChoice(item.button)),
          width(more),
        )
        folded = items.filter((_, index) => !shown[index])
      }
    }
    for (const item of folded) item.child.setAttribute(RAIL_FOLDED_ATTR, '')
    if (!folded.length) more?.setAttribute(RAIL_FOLDED_ATTR, '')
    const next = folded.map(({ button }) => ({
      label: (button.getAttribute('aria-label') || button.textContent || '').trim(),
      checked: button.hasAttribute('aria-pressed') || button.hasAttribute('aria-selected') ? isOpenChoice(button) : undefined,
      disabled: button.disabled,
      element: button,
    }))
    const nextSignature = next.map((item) => `${item.label}|${item.checked}|${item.disabled}`).join('\n')
    if (nextSignature !== signature.current) {
      signature.current = nextSignature
      setHidden(next)
    }
  }, [folds, itemClass])

  // Every draw, before paint: a changed label, choice or set of buttons is measured again.
  useLayoutEffect(fold)

  const latest = useRef(fold)
  latest.current = fold
  useEffect(() => {
    const row = rowRef.current
    if (!row) return undefined
    const again = () => latest.current()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(again) : null
    observer?.observe(row)
    const fonts = typeof document === 'undefined' ? undefined : document.fonts
    fonts?.addEventListener?.('loadingdone', again)
    return () => {
      observer?.disconnect()
      fonts?.removeEventListener?.('loadingdone', again)
    }
  }, [])

  return { rowRef, moreRef, hidden, folds }
}
