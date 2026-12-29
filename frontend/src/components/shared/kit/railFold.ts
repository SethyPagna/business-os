import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

// Below this viewport width a row of choices keeps one line and folds what does not fit into "..."; a desktop keeps
// its scrolling and wrapping rows as they were.
export const RAIL_FOLD_QUERY = '(max-width: 1023.98px)'
export const RAIL_FOLDED_ATTR = 'data-folded'

/**
 * Which items stay in the row. All of them when they fit; otherwise the open choice (never hidden), then the other
 * choices that are on while they fit, then as many from the start as fit beside the "..." button.
 */
export function fitRailItems(widths: readonly number[], gap: number, available: number, selected: number | readonly number[], moreWidth: number): boolean[] {
  const total = widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, widths.length - 1)
  if (total <= available + 0.5) return widths.map(() => true)
  const [open = -1, ...alsoOn] = typeof selected === 'number' ? [selected] : selected
  const shown = widths.map((_, index) => index === open)
  let used = moreWidth + (open >= 0 ? widths[open] + gap : 0)
  for (const index of alsoOn) {
    if (used + widths[index] + gap > available + 0.5) continue
    used += widths[index] + gap
    shown[index] = true
  }
  for (let index = 0; index < widths.length; index += 1) {
    if (index === open || alsoOn.includes(index)) continue
    used += widths[index] + gap
    if (used > available + 0.5) break
    shown[index] = true
  }
  return shown
}

export type FoldedItem = { label: string; checked?: boolean; disabled: boolean; element: HTMLButtonElement }

const isOpenChoice = (element: Element) => element.getAttribute('aria-pressed') === 'true' || element.getAttribute('aria-selected') === 'true'

// The chip's name in the "..." list. A count or badge is its own element that only CSS keeps apart from the words, so
// each element is separated; neighbouring text nodes are one phrase.
function choiceLabel(button: HTMLButtonElement): string {
  const named = button.getAttribute('aria-label')
  if (named) return named.trim()
  const parts: string[] = []
  let afterText = false
  for (const node of Array.from(button.childNodes)) {
    const isText = node.nodeType === 3
    if (isText && afterText) parts[parts.length - 1] += node.textContent || ''
    else parts.push(node.textContent || '')
    afterText = isText
  }
  return parts.map((part) => part.trim()).filter(Boolean).join(' · ')
}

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

// A chip is a child of the row, or the first child of a plain wrapper the caller keeps a ref on. Beside the chip the
// wrapper may hold only the open section's Refresh button.
function choiceOf(child: Element, itemClass: string): HTMLButtonElement | null {
  const button = child.tagName === 'BUTTON' ? child : child.firstElementChild
  if (button?.tagName !== 'BUTTON' || (itemClass && !button.classList.contains(itemClass))) return null
  if (button !== child && !Array.from(child.children).slice(1).every((extra) => extra.hasAttribute('data-section-title-action-host'))) return null
  return button as HTMLButtonElement
}

/**
 * Folds the buttons of `rowRef` that match `itemClass` (or every button child when empty) into the list the caller
 * draws in `moreRef`. A child marked `data-rail-label` is the row's caption and stays. The buttons stay mounted and only hidden, so the list's row presses the real one: same handler,
 * same permission, same disabled state. A row holding anything else than such buttons is left alone.
 */
export function useRailFold(itemClass: string, always = false) {
  const rowRef = useRef<HTMLDivElement | null>(null)
  const moreRef = useRef<HTMLDivElement | null>(null)
  const narrow = useRailFolds()
  const folds = always || narrow
  const [hidden, setHidden] = useState<FoldedItem[]>([])
  const signature = useRef('')
  const listed = useRef<HTMLButtonElement[]>([])
  const watch = useRef(() => {})
  // The widths the last pass left behind: a report of exactly these is the pass's own doing.
  const left = useRef(new WeakMap<Element, number>())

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
    // Every child, not only the choices: a chip that stopped being one must not stay hidden with no way to reach it.
    for (const child of all) child.removeAttribute(RAIL_FOLDED_ATTR)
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
          items.flatMap((item, index) => (isOpenChoice(item.button) ? [index] : [])),
          width(more),
        )
        folded = items.filter((_, index) => !shown[index])
      }
    }
    for (const item of folded) item.child.setAttribute(RAIL_FOLDED_ATTR, '')
    if (!folded.length) more?.setAttribute(RAIL_FOLDED_ATTR, '')
    // A filter turned off by keyboard can fold the chip that has focus, and a hidden button loses it: hand it to "...".
    const focused = folded.length && typeof document !== 'undefined' ? document.activeElement : null
    if (focused && folded.some(({ child }) => child.contains(focused))) more?.querySelector('button')?.focus()
    const next = folded.map(({ button }) => ({
      label: choiceLabel(button),
      checked: button.hasAttribute('aria-pressed') || button.hasAttribute('aria-selected') ? isOpenChoice(button) : undefined,
      disabled: button.disabled,
      element: button,
    }))
    const nextSignature = next.map((item) => `${item.label}|${item.checked}|${item.disabled}`).join('\n')
    // The buttons too: new ones with the same words must replace the old ones the list would press.
    if (nextSignature !== signature.current || next.some((item, index) => item.element !== listed.current[index])) {
      signature.current = nextSignature
      listed.current = next.map((item) => item.element)
      setHidden(next)
    }
    for (const element of [row, row.parentElement, ...(Array.from(row.children) as Element[])]) {
      if (element) left.current.set(element, element.getBoundingClientRect().width)
    }
  }, [folds, itemClass])

  // Every draw, before paint: a changed label, choice or set of buttons is measured again.
  useLayoutEffect(fold)
  useEffect(() => watch.current())

  const latest = useRef(fold)
  latest.current = fold
  useEffect(() => {
    const row = rowRef.current
    if (!row) return undefined
    // Never fold inside the observer's report: changing observed widths there is what raises "ResizeObserver loop
    // completed with undelivered notifications". One pass in the next frame, and none for widths a pass left itself.
    let frame = 0
    const again = () => {
      if (!frame) frame = window.requestAnimationFrame(() => { frame = 0; latest.current() })
    }
    const observer = typeof ResizeObserver === 'function'
      ? new ResizeObserver((entries) => {
        if (entries.some(({ target }) => target.getBoundingClientRect().width !== left.current.get(target))) again()
      })
      : null
    observer?.observe(row)
    // A row as wide as its content keeps its size when the screen grows: only the box around it changes.
    if (row.parentElement) observer?.observe(row.parentElement)
    // Each chip too: the Refresh button arrives in the open one after the row was drawn. Observing a chip twice
    // would report it again, so each is added once.
    const watched = new WeakSet<Element>()
    watch.current = () => {
      for (const child of Array.from(row.children ?? [])) {
        if (watched.has(child)) continue
        watched.add(child)
        observer?.observe(child)
      }
    }
    watch.current()
    const fonts = typeof document === 'undefined' ? undefined : document.fonts
    fonts?.addEventListener?.('loadingdone', again)
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      observer?.disconnect()
      fonts?.removeEventListener?.('loadingdone', again)
    }
  }, [])

  return { rowRef, moreRef, hidden, folds }
}
