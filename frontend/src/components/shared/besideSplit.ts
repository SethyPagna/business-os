// The border between a list and the details beside it: one place for every page, kept on this device.
export const SPLIT_STORAGE_KEY = 'bos_details_share'
const NORMAL_SHARE = 0.6
const MIN_DETAILS_PX = 384
const MIN_LIST_PX = 420
// The list beside the details: below the first width its cells stand close together, from the second it shows all its columns.
const TIGHT_LIST_PX = 425
const FULL_LIST_PX = 960

export type Split = { room: number; width: number; min: number; max: number }

export function splitFor(room: number, share: number): Split {
  const max = Math.max(MIN_DETAILS_PX, Math.round(room - MIN_LIST_PX))
  return { room, min: MIN_DETAILS_PX, max, width: Math.min(max, Math.max(MIN_DETAILS_PX, Math.round(room * share))) }
}

export function parseShare(raw: string | null): number {
  const value = Number(raw)
  return value > 0 && value < 1 ? value : NORMAL_SHARE
}

let share: number | null = null
let windows = 0
let openRow: HTMLElement | null = null

function currentShare(): number {
  if (share === null) {
    try { share = parseShare(localStorage.getItem(SPLIT_STORAGE_KEY)) } catch { share = NORMAL_SHARE }
  }
  return share
}

/** Called while the details are drawn: the row they belong to, as long as the list names one. */
export function rememberOpenRow(): void {
  // The window is drawn again with every letter typed in it.
  if (openRow?.isConnected && openRow.getAttribute('aria-current') === 'true') return
  openRow = Array.from(document.querySelectorAll<HTMLElement>('main [aria-current="true"]')).find((row) => row.getClientRects().length > 0) ?? openRow
}

function scrollerOf(node: HTMLElement): HTMLElement | null {
  for (let at = node.parentElement; at; at = at.parentElement) {
    if (at.scrollHeight > at.clientHeight && /auto|scroll/.test(getComputedStyle(at).overflowY)) return at
  }
  return null
}

/** The rows change their height with the columns; the open one stays where the person pressed it. */
function keepingTheRow(change: () => void): void {
  const before = openRow?.isConnected ? openRow.getBoundingClientRect().top : null
  change()
  if (before === null || !openRow) return
  const moved = openRow.getBoundingClientRect().top - before
  const scroller = moved ? scrollerOf(openRow) : null
  if (scroller) scroller.scrollTop += moved
}

function place(): Split {
  const list = document.querySelector('main')
  const split = splitFor(window.innerWidth - (list ? list.getBoundingClientRect().left : 0), currentShare())
  const left = split.room - split.width
  const columns = left >= FULL_LIST_PX ? 'full' : left < TIGHT_LIST_PX ? 'short tight' : 'short'
  const { style, dataset } = document.body
  if (dataset.beside !== columns || style.getPropertyValue('--beside-width') !== `${split.width}px`) {
    keepingTheRow(() => {
      style.setProperty('--beside-width', `${split.width}px`)
      dataset.beside = columns
    })
  }
  return split
}

/** From the first window beside the list to the last one the page is in two parts. */
export function holdSplit(placed: (split: Split) => void): () => void {
  const update = () => placed(place())
  windows += 1
  update()
  window.addEventListener('resize', update)
  return () => {
    window.removeEventListener('resize', update)
    windows -= 1
    // Another row's window may take over in the same step; the list is then not laid out twice.
    queueMicrotask(() => {
      if (windows) return
      keepingTheRow(() => {
        delete document.body.dataset.beside
        document.body.style.removeProperty('--beside-width')
      })
      openRow = null
    })
  }
}

/** `width` of the details in pixels; null is the normal place. */
export function moveSplit(width: number | null): Split {
  const room = place().room
  share = width === null ? NORMAL_SHARE : splitFor(room, width / room).width / room
  try {
    if (width === null) localStorage.removeItem(SPLIT_STORAGE_KEY)
    else localStorage.setItem(SPLIT_STORAGE_KEY, share.toFixed(4))
  } catch { /* without storage the place holds until the page is loaded again */ }
  return place()
}
