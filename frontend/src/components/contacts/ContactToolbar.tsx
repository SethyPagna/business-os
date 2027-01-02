import type { ReactNode, Ref } from 'react'
import { createPortal } from 'react-dom'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import Settings2 from 'lucide-react/dist/esm/icons/settings-2.js'
import LazyPortalMenu from '../shared/LazyPortalMenu'
import type { PortalMenuItem } from '../shared/PortalMenu'
import { useIsWideViewport } from '../../utils/useViewport.ts'

/** Manage and Add of a directory. A right that is missing draws nothing at all. */
export function contactPageActions({ manageLabel, manageItems, add }: {
  manageLabel: string
  manageItems: PortalMenuItem[]
  add: { label: string; short: string; onClick: () => void } | null
}): ReactNode {
  if (!manageItems.length && !add) return null
  return (
    <>
      {manageItems.length ? (
        <LazyPortalMenu
          align="auto"
          trigger={(
            <button
              type="button"
              className="inline-flex h-10 min-h-10 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-700 shadow-sm transition-colors hover:border-blue-400 hover:bg-blue-50/60 hover:text-blue-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-blue-500 dark:hover:bg-slate-700/80 dark:hover:text-blue-300 sm:text-sm"
              aria-haspopup="true"
              aria-label={manageLabel}
              title={manageLabel}
            >
              <Settings2 className="h-4 w-4 shrink-0" />
              <span className="whitespace-nowrap">{manageLabel}</span>
            </button>
          )}
          items={manageItems}
        />
      ) : null}
      {add ? (
        <button
          type="button"
          className="inline-flex h-10 min-h-10 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-blue-700 dark:border-blue-400 bg-blue-600 px-2.5 text-xs font-semibold text-white shadow-sm transition-colors hover:border-blue-800 hover:bg-blue-700 sm:text-sm"
          onClick={add.onClick}
          title={add.label}
          aria-label={add.label}
        >
          <Plus className="h-4 w-4 shrink-0" />
          <span className="whitespace-nowrap xl:hidden">{add.short}</span>
          <span className="hidden whitespace-nowrap xl:inline">{add.label}</span>
        </button>
      ) : null}
    </>
  )
}

const PINNED_ROW = 'sticky top-2 z-30 -mx-1 flex min-w-0 items-center gap-1.5 bg-gray-50 pb-2 pt-1 dark:bg-gray-900 sm:mx-0'

/**
 * The rows above a contact directory: its sections, History, search, the filter buttons and the pager. One row on a wide screen,
 * two below it; search and filters stay in place while the list scrolls. The page buttons go to the page's tab row when it hands
 * over a host there, and stand here otherwise.
 */
export default function ContactToolbar({ tabs, history, actions, actionHost, search, children, pagerRef }: {
  tabs?: ReactNode
  history: ReactNode
  actions: ReactNode
  actionHost?: HTMLElement | null
  search: ReactNode
  children: ReactNode
  pagerRef: Ref<HTMLDivElement>
}) {
  const wide = useIsWideViewport()
  const elsewhere = actionHost && actions ? createPortal(actions, actionHost) : null
  const own = !actionHost && actions ? <div className="ml-auto flex shrink-0 items-center gap-1.5" data-contact-page-actions="">{actions}</div> : null
  const sections = tabs ? <div className="min-w-0 max-w-full">{tabs}</div> : null
  const controls = (
    <>
      <div className="min-w-0 max-w-xs flex-1 basis-32">{search}</div>
      <div className="flex shrink-0 items-center gap-1.5">{children}</div>
    </>
  )
  const pager = <div ref={pagerRef} className="ml-auto flex max-w-full justify-end empty:hidden max-sm:basis-full max-sm:justify-center" data-contact-pager="" />

  if (wide) {
    return (
      <div data-contact-toolbar="" className={`${PINNED_ROW} beside:flex-wrap`}>
        {sections}
        {history}
        {controls}
        {pager}
        {own}
        {elsewhere}
      </div>
    )
  }
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-contact-section-row="">
        {sections}
        {history}
        {own}
      </div>
      <div data-contact-toolbar="" className={`${PINNED_ROW} flex-wrap`}>
        {controls}
        {pager}
      </div>
      {elsewhere}
    </>
  )
}
