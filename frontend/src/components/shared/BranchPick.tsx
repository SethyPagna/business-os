// Which branches a product window reads (owner, 27 Dec 2026): one 32 px chip in a title row, never a row of its own.
// "All branches" stands alone; the others are ticks. An empty choice means all. One branch only: its name, no button.
import Check from 'lucide-react/dist/esm/icons/check.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import LazyPortalMenu from './LazyPortalMenu'
import SoleBranchLabel from './SoleBranchLabel.tsx'
import { branchPickIds, toggleBranchPick } from '../../utils/productBranchChoice.ts'

export type BranchOption = { id: number; name: string }

type Translate = (key: string) => string | undefined

const word = (t: Translate, key: string, fallback: string): string => {
  const value = t(key)
  return value && value !== key ? value : fallback
}

function BranchPickList({ branches, value, onChange, onAll, onEscape, allLabel, closeMenu, focusTrigger }: {
  branches: BranchOption[]
  value: number[]
  onChange: (ids: number[]) => void
  onAll: () => void
  /** The list holds ticks that are not sent yet: Escape drops them. Absent when every tick is sent at once. */
  onEscape?: () => void
  allLabel: string
  closeMenu: () => void
  focusTrigger: () => void
}) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const rows = (): HTMLButtonElement[] => Array.from(listRef.current?.querySelectorAll('[data-branch-pick-row]') || []) as unknown as HTMLButtonElement[]
  useEffect(() => {
    const all = rows()
    ;(all.find((row) => row.getAttribute('aria-selected') === 'true') || all[0])?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Escape pressed with the focus outside the list still drops the ticks: capture runs before the menu closes.
  useEffect(() => {
    if (!onEscape) return
    const drop = (event: KeyboardEvent) => { if (event.key === 'Escape') onEscape() }
    document.addEventListener('keydown', drop, true)
    return () => document.removeEventListener('keydown', drop, true)
  }, [onEscape])
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && onEscape) {
      event.preventDefault()
      event.stopPropagation()
      onEscape()
      closeMenu()
      focusTrigger()
      return
    }
    if (event.key === 'Tab') {
      event.preventDefault()
      closeMenu()
      focusTrigger()
      return
    }
    const all = rows()
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'ArrowDown' ? at + 1 : event.key === 'ArrowUp' ? at - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : null
    if (next === null || !all.length) return
    event.preventDefault()
    all[(next + all.length) % all.length].focus()
  }
  const row = (key: string | number, label: string, active: boolean, ticked: boolean, onPick: () => void) => (
    <button
      key={key}
      type="button"
      role="option"
      aria-selected={active}
      data-branch-pick-row={key}
      onClick={onPick}
      className={`flex min-h-9 w-full items-center gap-2 px-3 text-left text-xs font-medium leading-relaxed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-500 [@media(pointer:coarse)]:min-h-11 ${active ? 'text-primary-800 dark:text-primary-300' : 'text-slate-700 dark:text-slate-200'} hover:bg-slate-100 dark:hover:bg-slate-700`}
    >
      {ticked ? (
        <span aria-hidden="true" className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border ${active ? 'border-primary-600 bg-primary-600 text-white' : 'border-slate-400 dark:border-slate-500'}`}>
          {active ? <Check className="h-3 w-3" /> : null}
        </span>
      ) : null}
      <span className="detail-scroll-text min-w-0 flex-1">{label}</span>
      {!ticked && active ? <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : null}
    </button>
  )
  return (
    <div ref={listRef} role="listbox" aria-multiselectable="true" aria-label={allLabel} onKeyDown={onKeyDown} className="max-h-72 overflow-y-auto">
      {row('all', allLabel, value.length === 0, false, onAll)}
      {branches.map((branch) => row(branch.id, branch.name, value.includes(branch.id), true, () => onChange(toggleBranchPick(value, branch.id, branches.map((entry) => entry.id)))))}
    </div>
  )
}

export default function BranchPick({ branches, value, onChange, t, className = '', applyOnClose = false, tall = false }: {
  branches: BranchOption[]
  value: number[]
  onChange: (ids: number[]) => void
  t: Translate
  className?: string
  /** In a row of full-size buttons the chip is as tall as they are, not 32 px with a wider touch area. */
  tall?: boolean
  /** For a page that reloads on a new choice: ticks stay in the open menu and are sent once when it closes; Escape drops them, "All branches" is sent at once. */
  applyOnClose?: boolean
}) {
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  // The ticks not yet sent. Held here, so a re-render behind the open menu keeps them.
  const [pending, setPending] = useState<number[] | null>(null)
  const pendingRef = useRef<number[] | null>(null)
  const hold = useCallback((ids: number[] | null) => { pendingRef.current = ids; setPending(ids) }, [])
  const drop = useCallback(() => hold(null), [hold])
  const sent = useRef({ ids: [] as number[], onChange })
  sent.current = { ids: branchPickIds(value, branches.map((entry) => entry.id)), onChange }
  const wasOpen = useRef(false)
  const settle = useCallback((open: boolean) => {
    if (open) { wasOpen.current = true; return }
    if (!wasOpen.current) return
    wasOpen.current = false
    // Back to the chip when the focus would be lost with the menu; a tap on another control keeps it there.
    const at = document.activeElement
    if (!at || at === document.body || at.hasAttribute('data-branch-pick-row') || wrapRef.current?.contains(at)) {
      const back = () => (wrapRef.current?.querySelector('button') as HTMLButtonElement | null)?.focus()
      back()
      // Again once the menu has gone: its first close draws the chip's button anew.
      setTimeout(back, 0)
    }
    const ids = pendingRef.current
    if (ids === null) return
    hold(null)
    if (ids.join() !== sent.current.ids.join()) sent.current.onChange(ids)
  }, [hold])
  if (!branches.length) return null
  if (branches.length === 1) {
    return <SoleBranchLabel name={branches[0].name} label={word(t, 'branch', 'Branch')} className={`max-w-[9rem] text-xs font-normal text-gray-500 dark:text-gray-400 ${className}`} />
  }
  const ids = branchPickIds(value, branches.map((entry) => entry.id))
  const allLabel = word(t, 'all_branches', 'All Branches')
  const label = !ids.length ? allLabel
    : ids.length === 1 ? branches.find((branch) => branch.id === ids[0])?.name || allLabel
      : word(t, 'branch_pick_count', '{n} branches').replace('{n}', String(ids.length))
  const focusChip = () => (wrapRef.current?.querySelector('button') as HTMLButtonElement | null)?.focus()
  return (
    <span ref={wrapRef} data-branch-pick="chip" className={`inline-flex min-w-0 shrink-0 ${className}`}>
      <LazyPortalMenu
        align="auto"
        onOpenChange={applyOnClose ? settle : undefined}
        menuClassName="w-56 max-w-[calc(100vw-1rem)]"
        trigger={(
          <button
            type="button"
            aria-label={`${word(t, 'branch', 'Branch')}: ${label}`}
            className={`relative inline-flex ${tall ? 'h-11 lg:h-10' : "h-8 before:absolute before:-inset-y-1.5 before:inset-x-0 before:content-['']"} max-w-[11rem] items-center gap-1 rounded-lg border px-2 text-xs font-semibold leading-relaxed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 ${ids.length ? 'border-primary-600 text-primary-700 dark:text-primary-300' : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'}`}
          >
            <span className="detail-scroll-text min-w-0">{label}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
          </button>
        )}
        content={({ closeMenu }) => (
          <BranchPickList
            branches={branches}
            value={applyOnClose ? pending ?? ids : ids}
            onChange={applyOnClose ? hold : onChange}
            onAll={applyOnClose ? () => {
              hold(null)
              closeMenu()
              focusChip()
              if (ids.length) onChange([])
            } : () => onChange([])}
            onEscape={applyOnClose ? drop : undefined}
            allLabel={allLabel}
            closeMenu={closeMenu}
            focusTrigger={focusChip}
          />
        )}
      />
    </span>
  )
}
