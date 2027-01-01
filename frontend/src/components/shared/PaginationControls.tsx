import { createContext, useContext, useEffect, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import ChevronLeft from 'lucide-react/dist/esm/icons/chevron-left.js'
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.js'
import { clampPageNumber, pagerState, unknownTotalPagerState } from '../../utils/pagerState.ts'

export const PAGE_SIZE_OPTIONS: number[] = [20, 50, 100]

// The default row count for every list in the admin app.
//
// Was written as PAGE_SIZE_OPTIONS[1] -- an index into the options array,
// which made "the default" and "the middle option" the same fact by
// accident: reordering or inserting an option would silently move the
// default. It is now its own named constant, so the two can change
// independently.
//
// 20 rather than 50 by request: 50 rows is a long scroll on a phone and a
// heavier query for a catalogue this size. Anyone who wants more can still
// pick 50 or 100 from the selector, and that choice is echoed back by the
// server and kept.
export const DEFAULT_PAGE_SIZE = 20

// POS is the one deliberate exception. A cashier is scanning through a grid
// of product cards looking for the next item rather than reading rows, so
// paging every 20 interrupts the actual task. 30 keeps that flow while
// staying well under the old 50.
export const POS_DEFAULT_PAGE_SIZE = 30

type Translate = (key: string) => string | undefined

type NumericInput = number | string | null | undefined

export interface PaginationControlsProps {
  page?: NumericInput
  pageSize?: NumericInput
  totalItems?: NumericInput
  totalItemsKnown?: boolean
  pageItems?: number
  /** Without a known total: whether the server said that more follow. Left out, a full page means more. */
  hasNext?: boolean
  onPageChange?: (page: number) => void
  onPageSizeChange?: (pageSize: number) => void
  pageSizeOptions?: number[]
  label?: string
  t?: Translate
  className?: string
  compact?: boolean
  compactPageInput?: boolean
  editablePageInput?: boolean
  editablePageSizeInput?: boolean
  // Opt-in single-line compact form the user asked for: "‹ page (1-20) / total ›".
  // The item range doubles as the per-page trigger -- tapping "1-20" opens the
  // 20/50/100 options -- so the separate per-page column disappears and the
  // whole control fits inline next to a Select-all checkbox. Only applies with
  // `compact`; leaving it off keeps the existing three-column compact layout,
  // so callers that don't set it are unaffected.
  rangeAsPageSize?: boolean
  /** Tight visual form for a centered pager between two fixed action slots. */
  compactCentered?: boolean
  // Opt-in CENTRED single-line form for the public storefront. The default
  // three-part admin row -- a "Showing 1-50 of 3,555 products" summary on the
  // left, then a labelled per-page column and the pager pushed to the right
  // edge -- is what a shopper was being shown above and below the product
  // grid. This variant drops the summary, keeps an editable page number
  // between visible Back/Next controls, and centres the whole thing.
  // 2026-09-15 (owner): Back first, then the size selector, then page/total,
  // then Next. 2026-09-17, P10-20 (owner: "no need to show rows per page
  // options"): the size selector is gone from every layout, so the row is
  // simply Back, page/total, Next. 'default' stays the default,
  // so every admin consumer of this control renders exactly as before.
  layout?: 'default' | 'centered'
  /** Owner 14 Nov: every pager is mounted twice from ONE state, above and below the list.
   * Normally set by wrapping the element in <TopPager>; an explicit value wins. 'top' has no
   * live region, so a screen reader hears one announcement, from the bottom pager. */
  position?: 'top' | 'bottom'
}

const PagerPositionContext = createContext<'top' | 'bottom'>('bottom')

const pendingRepairs = new WeakMap<object, number>()

/** True for the first mount in a commit to ask `onPageChange` to move to `target`; false for any
 * other mount sharing that callback until the commit's effects are done (a microtask later). */
function claimPageRepair(onPageChange: unknown, target: number): boolean {
  if (typeof onPageChange !== 'function') return true
  if (pendingRepairs.get(onPageChange) === target) return false
  pendingRepairs.set(onPageChange, target)
  queueMicrotask(() => { pendingRepairs.delete(onPageChange) })
  return true
}

/** Mounts a pager element as the passive TOP instance. A page builds ONE pager element from its
 * one state and renders it twice -- `<TopPager>{pager}</TopPager>` above the list, `{pager}`
 * below -- so there is a single set of props, a single request, and no second source of truth. */
export function TopPager({ children }: { children?: ReactNode }) {
  return <PagerPositionContext.Provider value="top">{children}</PagerPositionContext.Provider>
}

export function clampPage(page: NumericInput, totalItems: NumericInput, pageSize: NumericInput): number {
  return clampPageNumber(page, totalItems, pageSize, DEFAULT_PAGE_SIZE)
}

export function paginateItems<T>(items: readonly T[] = [], page: NumericInput = 1, pageSize: NumericInput = DEFAULT_PAGE_SIZE): T[] {
  const list = Array.isArray(items) ? items : []
  const parsedPageSize = Number(pageSize || DEFAULT_PAGE_SIZE)
  const safePageSize = Number.isFinite(parsedPageSize) && parsedPageSize > 0 ? parsedPageSize : DEFAULT_PAGE_SIZE
  const safePage = clampPage(page, list.length, safePageSize)
  const start = (safePage - 1) * safePageSize
  return list.slice(start, start + safePageSize)
}

export default function PaginationControls({
  page = 1,
  pageSize = DEFAULT_PAGE_SIZE,
  totalItems = 0,
  totalItemsKnown = true,
  pageItems = 0,
  hasNext,
  onPageChange,
  // onPageSizeChange, pageSizeOptions and editablePageSizeInput stay in
  // PaginationControlsProps (many callers still pass them) but P10-20
  // removed the last rows-per-page selector that read them, so they are no
  // longer destructured here -- doing so is a dead local, not behaviour.
  label = 'records',
  t,
  className = '',
  compact = false,
  compactPageInput = false,
  editablePageInput = true,
  rangeAsPageSize = false,
  compactCentered = false,
  layout = 'default',
  position,
}: PaginationControlsProps) {
  const contextPosition = useContext(PagerPositionContext)
  // One shared kernel (utils/pagerState.ts) answers all of it: the clamped
  // page, the page count, the item range, whether each arrow is dead, and
  // whether the control renders at all.
  const knownState = pagerState(page, totalItems, pageSize, DEFAULT_PAGE_SIZE)
  const unknownTotal = layout === 'default' && compact && rangeAsPageSize && !totalItemsKnown
  const state = unknownTotal
    ? unknownTotalPagerState(page, pageSize, pageItems, DEFAULT_PAGE_SIZE) : knownState
  const { total, totalPages } = knownState
  const { start, end, backDisabled } = state
  const nextDisabled = unknownTotal && hasNext != null ? !hasNext : state.nextDisabled
  const safePageSize = state.pageSize
  const safePage = state.page
  const pageLabel = typeof t === 'function' ? (t('page') || 'Page') : 'Page'
  const ofLabel = typeof t === 'function' ? (t('of') || 'of') : 'of'
  const showingLabel = typeof t === 'function' ? (t('showing') || 'Showing') : 'Showing'
  const backLabel = typeof t === 'function' ? (t('back') || 'Back') : 'Back'
  const nextLabel = typeof t === 'function' ? (t('next') || 'Next') : 'Next'
  // Owner 14 Nov order: [Back] [item range / total] [page / pages] [Next]. The range is plain
  // text; with an unknown total (cursor pagers) it is the range alone, never a made-up total.
  const rangeText = unknownTotal
    ? `${start.toLocaleString()}-${end.toLocaleString()}`
    : `${start.toLocaleString()}-${end.toLocaleString()} / ${total.toLocaleString()}`
  const isTop = (position ?? contextPosition) === 'top'
  // Pressing Back/Next swaps the list silently: focus stays on the arrow, whose name does not change, so
  // nothing is spoken. EVERY layout therefore carries exactly one polite live region, on the BOTTOM mount only
  // (the top mount stays silent, so the move is heard once). It names the page and the range / total, and,
  // like the rest of the control, speaks only what is known (a cursor pager has no page count to claim).
  const liveRegion = isTop ? null : (
    <span className="sr-only" aria-live="polite">
      {unknownTotal ? `${pageLabel} ${safePage}, ${rangeText}` : `${pageLabel} ${safePage} ${ofLabel} ${totalPages}, ${rangeText}`}
    </span>
  )
  // Staff pagers keep the words Back and Next from 340px, every phone in use (owner, 26 Dec 2026). The wider public-shop pager has no room
  // for them below 400px: there the button keeps its icon, tooltip and accessible name.
  const edgeTextClass = compact ? 'whitespace-nowrap max-[339px]:hidden' : 'whitespace-nowrap max-[399px]:hidden'
  // The draft follows the committed page IN THE SAME RENDER that commits it (state adjusted during
  // render, not in an effect). The top and bottom mounts each own a draft; with an effect, a page
  // change painted first and the box caught up a render later, so a reader (or a typist, whose
  // selected text the late reset replaced, giving "61737") saw the previous page in the other
  // mount. Every mount now shows the committed page the moment the page is committed.
  const [pageDraft, setPageDraft] = useState(String(safePage))
  const [draftPage, setDraftPage] = useState(safePage)
  if (draftPage !== safePage) {
    setDraftPage(safePage)
    setPageDraft(String(safePage))
  }

  // A filtered or deleted last page can leave the parent holding a page that
  // no longer exists.  Rendering the clamped number alone makes the controls
  // look correct but sends the next request with the stale offset, so Back /
  // Next appears unresponsive. Keep the controlled page in sync for every
  // list that uses this shared control.
  //
  // The top and bottom mounts share ONE onPageChange (one element, mounted twice), and both
  // would notice the stale page in the same commit. claimPageRepair lets only the first ask,
  // so a repair is one parent update -- and one request -- not two. It is not tied to a
  // position: a page that hides its bottom pager on a single page still gets repaired.
  useEffect(() => {
    if (unknownTotal) return
    const requestedPage = Math.max(1, Number(page || 1))
    if (Number.isFinite(requestedPage) && requestedPage !== safePage && claimPageRepair(onPageChange, safePage)) {
      onPageChange?.(safePage)
    }
  }, [page, safePage, onPageChange, unknownTotal])

  const commitPageDraft = (value: string = pageDraft) => {
    const parsed = Number.parseInt(String(value || '').trim(), 10)
    if (!Number.isFinite(parsed)) {
      setPageDraft(String(safePage))
      return
    }
    const next = unknownTotal
      ? unknownTotalPagerState(parsed, safePageSize, pageItems, DEFAULT_PAGE_SIZE).page
      : clampPage(parsed, total, safePageSize)
    onPageChange?.(next)
    setPageDraft(String(next))
  }

  const handlePageInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      commitPageDraft(event.currentTarget.value)
      event.currentTarget.blur()
    } else if (event.key === 'Escape') {
      setPageDraft(String(safePage))
      event.currentTarget.blur()
    }
  }

  if (!state.visible) return null

  if (layout === 'centered') {
    // Storefront pager: ONE centred pill, "< Back  20  1 / 72  Next >", mounted
    // identically above and below the grid.
    //
    // Order is the owner's (2026-09-15, supersedes 2026-09-14's page-size-
    // first order): Back, then the page-size selector, then the editable
    // page field and total page count, then Next. All controls keep a 36px
    // hit area (2026-09-18: trimmed from 40px, see below) and an inset
    // keyboard focus ring so the rounded pill does not clip the indicator.
    // 2026-09-18 (owner): "the back items per page, page number and number
    // of pages and next button are too fat and large. make it more
    // consistent." 40px controls (h-10, px-3) on a pill whose only job is
    // Back / page / Next read oversized next to the rest of the storefront's
    // compact chrome (the header's own icon buttons are h-8/h-9). Trimmed to
    // 36px (h-9, px-2.5) -- still a real tap target, just no longer the
    // biggest thing on the row.
    const focusRingClass = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500'
    const arrowButtonClass = `inline-flex h-9 shrink-0 items-center gap-0.5 px-2.5 text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:cursor-not-allowed disabled:bg-transparent disabled:text-slate-300 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-white dark:disabled:text-slate-600 ${focusRingClass}`
    const countClass = 'h-9 shrink-0 whitespace-nowrap px-2 text-xs font-semibold leading-9 text-slate-500 dark:text-slate-400'
    // The page box takes its width from what it prints. `ch` is the width of
    // "0" in the current font, which is the right unit for a numeric field.
    //
    // With a FLOOR, though. Removing the fixed `w-9` closed the gap the owner
    // circled, and then overshot: at text-xs a `ch` is about 6-7px, so a
    // one-digit page gave `calc(1ch + 0.5rem)` ~= 15px of tap target -- far
    // narrower than the box it replaced, on the storefront's only page-jump
    // control, and below the 36px floor the arrows beside it now keep.
    // `max()` keeps both facts: 36px minimum, and it still grows with the
    // digits so "108" is snug and nothing reserves room for digits that are
    // not there. `min-w-9` rather than `min-w-0` for the same reason -- a
    // flex child told it may collapse below its content is the one thing that
    // could undo the floor.
    const pageDigits = Math.max(1, String(editablePageInput ? pageDraft : safePage).length)
    // P10-20: the per-page chooser this pill used to carry is gone (owner:
    // "no need to show rows per page options"), so the single-page early
    // return that existed only to keep that chooser reachable is gone with
    // it -- this layout now falls back to the same `state.visible` gate
    // (checked above) every other layout already uses.
    // A LANDMARK, not a bare div. This row is the storefront's whole
    // navigation between pages of the catalogue, and as a `<div>` it appeared
    // in no landmark list, so the one control a screen-reader user most needs
    // to jump to was the one they had to hunt for.
    //
    // The name is composed from `page`, which every one of the 17 portal
    // language packs already translates (portalLanguagePacks.ts), rather than
    // from a `pagination` key added for this row alone: the storefront's
    // `copy()` resolves through those packs, so a new key would be English in
    // 15 languages and would duplicate a string that already exists.
    //
    // And it SAYS where it went. Pressing Next swapped the grid silently: the
    // focus stays on Next, whose accessible name does not change, so nothing
    // was announced at all. The polite live region carries the page and the
    // total. Only the bottom mount carries it (see liveRegion), so the
    // move is heard once.
    return (
      <nav className={`flex w-full flex-wrap items-center justify-center gap-2 ${className}`} aria-label={pageLabel}>
        <div className="inline-flex max-w-full items-center rounded-full border border-slate-300 bg-white text-xs font-semibold text-slate-800 shadow-sm dark:border-slate-600 dark:bg-slate-950 dark:text-slate-100">
          <button
            type="button"
            className={`${arrowButtonClass} rounded-l-full`}
            disabled={backDisabled}
            onClick={() => onPageChange?.(safePage - 1)}
            aria-label={backLabel}
            title={backLabel}
          >
            <ChevronLeft className="h-4 w-4" strokeWidth={2.5} />
            <span className={edgeTextClass}>{backLabel}</span>
          </button>
          <span data-pager-range translate="no" className={`${countClass} notranslate border-x border-slate-200 tabular-nums dark:border-slate-700`}>{rangeText}</span>
          <div className="inline-flex min-w-0 shrink items-center">
            {editablePageInput ? (
              <>
                <span className="sr-only">{pageLabel}</span>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label={pageLabel}
                  style={{ width: `max(2.25rem, calc(${pageDigits}ch + 0.5rem))` }}
                  className={`h-9 min-w-9 border-0 bg-transparent px-0 text-center text-xs font-semibold text-slate-800 outline-none dark:text-slate-100 ${focusRingClass}`}
                  value={pageDraft}
                  onChange={(event) => setPageDraft(event.target.value.replace(/[^\d]/g, '') || '')}
                  onBlur={(event) => commitPageDraft(event.currentTarget.value)}
                  onKeyDown={handlePageInputKeyDown}
                />
              </>
            ) : (
              <span translate="no" className="notranslate px-1 text-xs font-semibold text-slate-800 dark:text-slate-100">{safePage}</span>
            )}
            <span translate="no" className={`${countClass} notranslate`}>/ {totalPages}</span>
          </div>
          <button
            type="button"
            className={`${arrowButtonClass} rounded-r-full`}
            disabled={nextDisabled}
            onClick={() => onPageChange?.(safePage + 1)}
            aria-label={nextLabel}
            title={nextLabel}
          >
            <span className={edgeTextClass}>{nextLabel}</span>
            <ChevronRight className="h-4 w-4" strokeWidth={2.5} />
          </button>
        </div>
        {liveRegion}
      </nav>
    )
  }

  if (compact && rangeAsPageSize) {
    // The user's "‹ page (1-20) / total ›" form. Everything lives on one line
    // inside a single pill so it can sit in the Select-all row: prev, the
    // editable current page, the item-range chip, the total page count, and
    // next.
    // P10-20: the range chip used to double as the per-page dropdown
    // trigger; the owner no longer wants a rows-per-page control anywhere,
    // so it is now always the plain item-range span -- onPageSizeChange is
    // still accepted (some callers still pass it) but nothing renders it.
    const arrowButtonClass = `inline-flex h-10 shrink-0 items-center gap-0.5 text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:cursor-not-allowed disabled:bg-transparent disabled:text-slate-300 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-white dark:disabled:text-slate-600 ${compactCentered ? 'px-0.5 text-[10px]' : 'px-1'}`
    const arrowIconClass = compactCentered ? 'h-3 w-3' : 'h-4 w-4'
    const compactPageDigits = Math.max(1, String(editablePageInput ? pageDraft : safePage).length)
    return (
      <div className={`mx-auto flex w-fit max-w-full items-center rounded-lg border border-slate-300 bg-white font-semibold text-slate-800 shadow-sm dark:border-slate-600 dark:bg-slate-950 dark:text-slate-100 ${compactCentered ? 'text-[10px]' : 'text-xs'} ${className}`}>
        <button
          type="button"
          className={`${arrowButtonClass} rounded-l-lg`}
          disabled={backDisabled}
          onClick={() => onPageChange?.(safePage - 1)}
          aria-label={backLabel}
          title={backLabel}
        >
          <ChevronLeft className={arrowIconClass} strokeWidth={2.5} />
          <span className={edgeTextClass}>{backLabel}</span>
        </button>
        <div className={`inline-flex min-w-0 items-center ${compactCentered ? 'gap-0 px-0' : 'gap-0.5 px-0.5'}`}>
          {/* Order per request: the item-range chip FIRST, then the editable
              page number, then the total page count. */}
          <span data-pager-range translate="no" className="notranslate whitespace-nowrap px-1 text-xs font-semibold tabular-nums text-slate-800 dark:text-slate-100">{rangeText}</span>
          {editablePageInput ? (
            <>
              <span className="sr-only">{pageLabel}</span>
              <input
                type="text"
                inputMode="numeric"
                aria-label={pageLabel}
                style={compactCentered ? { width: `max(1.75rem, calc(${compactPageDigits}ch + 0.75rem))` } : undefined}
                className={`h-10 border-0 bg-transparent px-0 text-center font-semibold text-slate-800 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 dark:text-slate-100 ${compactCentered ? 'min-w-7 shrink-0 text-[10px]' : 'w-8 text-xs'}`}
                value={pageDraft}
                onChange={(event) => setPageDraft(event.target.value.replace(/[^\d]/g, '') || '')}
                onBlur={(event) => commitPageDraft(event.currentTarget.value)}
                onKeyDown={handlePageInputKeyDown}
              />
            </>
          ) : (
              <span translate="no" className={`notranslate ${compactCentered ? 'px-0 text-[10px]' : 'px-0.5 text-xs'} font-semibold text-slate-800 dark:text-slate-100`}>{safePage}</span>
          )}
          <span translate="no" className={`notranslate shrink-0 whitespace-nowrap font-semibold text-slate-500 dark:text-slate-400 ${compactCentered ? 'text-[10px]' : 'text-xs'}`}>/ {unknownTotal ? '—' : totalPages}</span>
        </div>
        <button
          type="button"
          className={`${arrowButtonClass} rounded-r-lg`}
          disabled={nextDisabled}
          onClick={() => onPageChange?.(safePage + 1)}
          aria-label={nextLabel}
          title={nextLabel}
        >
          <span className={edgeTextClass}>{nextLabel}</span>
          <ChevronRight className={arrowIconClass} strokeWidth={2.5} />
        </button>
        {liveRegion}
      </div>
    )
  }

  if (compact) {
    // Keep blank edits usable, but an oversized paste cannot grow the pill
    // beyond the available page range. Normalize leading zeroes as well.
    const boundedDraft = (value: string) => {
      const digits = value.replace(/[^\d]/g, '').replace(/^0+(?=\d)/, '')
      return Number(digits) > totalPages ? String(totalPages) : digits
    }
    const compactDraft = boundedDraft(pageDraft)
    const compactDigits = Math.max(1, compactDraft.length)
    // One row at any count. A seven-digit total ("2,469,101-2,469,120 / 2,469,120" beside
    // "123456 / 123456") cannot fit 272px at 11px, and the range must never shrink or clip, so
    // long strings step down to 9px with tight padding; everyday counts keep the 11px look.
    const dense = rangeText.length + `${safePage} / ${totalPages}`.length > 40
    const edgePad = dense ? 'px-0.5' : 'px-1'
    const textSize = dense ? 'text-[9px]' : 'text-[11px]'
    return (
      <div className={`max-w-full text-xs text-slate-600 dark:text-slate-300 ${className}`}>
        {/* One row, owner 14 Nov order: Back, item range / total, page / pages, Next. */}
        <div className="mx-auto flex w-fit max-w-full items-center justify-center overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-950">
          <button
            type="button"
            className={`inline-flex h-7 shrink-0 items-center gap-0.5 ${edgePad} text-slate-500 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800`}
            disabled={backDisabled}
            onClick={() => onPageChange?.(safePage - 1)}
            aria-label={backLabel}
            title={backLabel}
          >
            <ChevronLeft className="h-4 w-4" />
            <span className={edgeTextClass}>{backLabel}</span>
          </button>
          <span data-pager-range translate="no" className={`notranslate shrink-0 whitespace-nowrap ${dense ? 'px-1' : 'px-1.5'} py-1 ${textSize} font-semibold tabular-nums text-slate-700 dark:text-slate-100`}>{rangeText}</span>
          {compactPageInput ? (
            <div className={`inline-flex shrink-0 items-center justify-center ${dense ? 'gap-0.5 px-0.5' : 'gap-1 px-1'} ${textSize} font-semibold tabular-nums text-slate-700 dark:text-slate-100`}>
              <input
                type="text"
                inputMode="numeric"
                aria-label={pageLabel}
                style={{ width: `max(2.25rem, calc(${compactDigits}ch + 0.5rem))` }}
                className={`h-7 min-w-9 border-0 bg-transparent px-0 text-center ${textSize} font-semibold text-slate-700 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 dark:text-slate-100`}
                value={compactDraft}
                onChange={(event) => {
                  setPageDraft(boundedDraft(event.target.value))
                }}
                onBlur={(event) => commitPageDraft(event.currentTarget.value)}
                onKeyDown={handlePageInputKeyDown}
              />
              <span translate="no" className={`notranslate shrink-0 ${textSize} font-semibold text-slate-500 dark:text-slate-300`}>/ {totalPages}</span>
            </div>
          ) : (
            <span data-pager-page translate="no" className={`notranslate shrink-0 whitespace-nowrap ${edgePad} text-center ${textSize} font-semibold tabular-nums text-slate-700 dark:text-slate-100`}>
              <span aria-hidden="true">{safePage} / {totalPages}</span>
              <span className="sr-only">{pageLabel} {safePage} {ofLabel} {totalPages}</span>
            </span>
          )}
          <button
            type="button"
            className={`inline-flex h-7 shrink-0 items-center gap-0.5 ${edgePad} text-slate-500 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800`}
            disabled={nextDisabled}
            onClick={() => onPageChange?.(safePage + 1)}
            aria-label={nextLabel}
            title={nextLabel}
          >
            <span className={edgeTextClass}>{nextLabel}</span>
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
        {liveRegion}
      </div>
    )
  }

  return (
    <div className={`text-xs text-slate-600 dark:text-slate-300 ${className}`}>
      {/* P10-20: no rows-per-page selector. Owner 14 Nov: ONE row, Back, the item range of
          the total, page / pages, Next. The long "Showing ... label" wording is for wider
          screens; a phone keeps just "21-40 / 1,234" so the row stays one line. */}
      <div className="mx-auto flex w-fit max-w-full items-center overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm dark:border-slate-700 dark:bg-slate-950">
        <button
          type="button"
          className="inline-flex h-9 shrink-0 items-center gap-0.5 bg-white px-1.5 text-slate-500 sm:px-3 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-slate-950 dark:text-slate-300 dark:hover:bg-slate-800"
          disabled={backDisabled}
          onClick={() => onPageChange?.(safePage - 1)}
          aria-label={backLabel}
          title={backLabel}
        >
          <ChevronLeft className="h-4 w-4" />
          <span className={edgeTextClass}>{backLabel}</span>
        </button>
        <span data-pager-range translate="no" className="notranslate min-w-0 whitespace-nowrap px-1.5 text-[11px] font-medium tabular-nums sm:px-3 sm:text-xs">
          <span className="hidden sm:inline">{showingLabel} </span>{rangeText}<span className="hidden sm:inline"> {label}</span>
        </span>
        {editablePageInput ? (
          <div className="inline-flex shrink-0 items-center justify-center gap-0.5 px-1 py-1.5 font-semibold sm:gap-1 sm:px-3">
            <span className="sr-only">{pageLabel}</span>
            <input
              type="text"
              inputMode="numeric"
              aria-label={pageLabel}
              className="h-5 w-8 border-0 sm:w-10 bg-transparent p-0 text-center text-xs font-semibold text-slate-700 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 dark:text-slate-100"
              value={pageDraft}
              onChange={(event) => setPageDraft(event.target.value.replace(/[^\d]/g, '') || '')}
              onBlur={(event) => commitPageDraft(event.currentTarget.value)}
              onKeyDown={handlePageInputKeyDown}
            />
            <span translate="no" className="notranslate text-slate-500 dark:text-slate-300">/ {totalPages}</span>
          </div>
        ) : (
          <span className="shrink-0 whitespace-nowrap px-2 py-2 sm:px-3 text-center font-semibold">
            {pageLabel} <span translate="no" className="notranslate">{safePage}</span> {ofLabel} <span translate="no" className="notranslate">{totalPages}</span>
          </span>
        )}
        <button
          type="button"
          className="inline-flex h-9 shrink-0 items-center gap-0.5 bg-white px-1.5 text-slate-500 sm:px-3 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-slate-950 dark:text-slate-300 dark:hover:bg-slate-800"
          disabled={nextDisabled}
          onClick={() => onPageChange?.(safePage + 1)}
          aria-label={nextLabel}
          title={nextLabel}
        >
          <span className={edgeTextClass}>{nextLabel}</span>
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
      {liveRegion}
    </div>
  )
}
