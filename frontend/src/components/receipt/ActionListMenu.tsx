import { forwardRef, useCallback, useEffect, useRef } from 'react'
import type { ButtonHTMLAttributes, KeyboardEvent, ReactNode } from 'react'
import Check from 'lucide-react/dist/esm/icons/check.js'
import LazyPortalMenu from '../shared/LazyPortalMenu'

export type ActionListItem = {
  label: string
  icon?: ReactNode
  onSelect: () => void
  disabled?: boolean
  /** A choice of an option (size, language): shown as ticked when true. */
  checked?: boolean
  /** The ticked options are independent: several can be on at once. */
  multiple?: boolean
  tone?: 'warning'
  /** Why a disabled row cannot be used. */
  note?: string
}

export type ActionListGroup = { heading?: string; items: ActionListItem[] }

// The menu opener. LazyPortalMenu clones its trigger with aria-haspopup={true};
// this puts the list's real role back.
const Opener = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement>>(
  function Opener(props, ref) {
    return <button {...props} ref={ref} type="button" aria-haspopup="menu" />
  },
)

/** A button that opens a short vertical list of actions: one per row, 44 px tall. */
export default function ActionListMenu({
  label,
  className,
  disabled,
  groups,
  children,
}: {
  label: string
  className: string
  disabled?: boolean
  groups: ActionListGroup[]
  children: ReactNode
}) {
  const openerRef = useRef<HTMLButtonElement | null>(null)
  // A frame after the list closes. Only while nothing else has focus: a panel the choice opened keeps it.
  const returnFocus = () => {
    window.requestAnimationFrame(() => {
      const active = document.activeElement
      if (!active || active === document.body || active.closest('[data-portal-menu-content]')) openerRef.current?.focus()
    })
  }
  return (
    <LazyPortalMenu
      align="auto"
      // LazyPortalMenu draws a new opener when the list closes, so after Escape
      // focus is on the page: give it back to the opener.
      onOpenChange={(open) => {
        if (!open) returnFocus()
      }}
      triggerWrapperClassName="shrink-0"
      menuClassName="min-w-[13rem] max-w-[18rem]"
      trigger={(
        <Opener ref={openerRef} className={className} disabled={disabled} aria-label={label} title={label}>
          {children}
        </Opener>
      )}
      content={({ closeMenu }) => (
        <ActionList
          label={label}
          groups={groups}
          close={() => {
            closeMenu()
            returnFocus()
          }}
        />
      )}
    />
  )
}

export function ActionList({ label, groups, close }: { label: string; groups: ActionListGroup[]; close: () => void }) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const rows = useCallback(
    () => Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') || []),
    [],
  )
  // The list is in a portal at the end of the page, out of reach of Tab from
  // the opener, so focus moves into it.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => rows()[0]?.focus({ preventScroll: true }))
    return () => window.cancelAnimationFrame(frame)
  }, [rows])

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') { event.preventDefault(); close(); return }
    const list = rows()
    const at = list.indexOf(document.activeElement as HTMLButtonElement)
    const to = event.key === 'ArrowDown' ? (at + 1) % list.length
      : event.key === 'ArrowUp' ? (at - 1 + list.length) % list.length
        : event.key === 'Home' ? 0
          : event.key === 'End' ? list.length - 1
            : -1
    if (to < 0) return
    event.preventDefault()
    list[to]?.focus()
  }

  return (
    <div ref={listRef} role="menu" aria-label={label} onKeyDown={moveFocus}>
      {groups.map((group, groupIndex) => (
        <div
          key={group.heading || groupIndex}
          role="group"
          aria-label={group.heading}
          className={groupIndex ? 'border-t border-gray-100 dark:border-neutral-700' : ''}
        >
          {group.heading ? (
            <div aria-hidden="true" className="px-3 pb-0.5 pt-2 text-xs font-semibold leading-relaxed text-gray-500 dark:text-gray-400">
              {group.heading}
            </div>
          ) : null}
          {group.items.map((item) => (
            <button
              key={item.label}
              type="button"
              role={item.checked === undefined ? 'menuitem' : item.multiple ? 'menuitemcheckbox' : 'menuitemradio'}
              aria-checked={item.checked}
              disabled={item.disabled}
              // Acts inside the tap itself: Print opens its window here, and a
              // browser only allows that during the tap.
              onClick={() => { item.onSelect(); close() }}
              className={`flex min-h-11 w-full items-center gap-2.5 px-3 py-1.5 text-left text-sm leading-normal hover:bg-gray-50 focus:outline-none focus-visible:bg-blue-50 disabled:opacity-50 dark:hover:bg-gray-700 dark:focus-visible:bg-blue-900/30 ${item.checked ? 'font-semibold text-blue-700 dark:text-blue-300' : item.tone === 'warning' ? 'font-medium text-orange-700 dark:text-orange-300' : 'font-medium text-gray-700 dark:text-gray-200'}`}
            >
              {item.icon ? <span aria-hidden="true" className="inline-flex shrink-0">{item.icon}</span> : null}
              <span className="min-w-0 flex-1">
                {item.label}
                {item.note ? <span className="block text-xs font-normal">{item.note}</span> : null}
              </span>
              {item.checked ? <Check aria-hidden="true" className="h-4 w-4 shrink-0" /> : null}
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}
