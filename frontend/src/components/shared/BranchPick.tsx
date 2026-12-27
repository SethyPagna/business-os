// Which branches a product window reads (owner, 27 Dec 2026): one 32 px chip in a title row, never a row of its own.
// "All branches" stands alone; the others are ticks. An empty choice means all. One branch only: its name, no button.
import Check from 'lucide-react/dist/esm/icons/check.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import LazyPortalMenu from './LazyPortalMenu'
import SoleBranchLabel from './SoleBranchLabel.tsx'
import { branchPickIds, toggleBranchPick } from '../../utils/productBranchChoice.ts'

export type BranchOption = { id: number; name: string }

type Translate = (key: string) => string | undefined

const word = (t: Translate, key: string, fallback: string): string => {
  const value = t(key)
  return value && value !== key ? value : fallback
}

function BranchPickList({ branches, value, onChange, allLabel, closeMenu, focusTrigger }: {
  branches: BranchOption[]
  value: number[]
  onChange: (ids: number[]) => void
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
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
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
      {row('all', allLabel, value.length === 0, false, () => onChange([]))}
      {branches.map((branch) => row(branch.id, branch.name, value.includes(branch.id), true, () => onChange(toggleBranchPick(value, branch.id, branches.map((entry) => entry.id)))))}
    </div>
  )
}

export default function BranchPick({ branches, value, onChange, t, className = '' }: {
  branches: BranchOption[]
  value: number[]
  onChange: (ids: number[]) => void
  t: Translate
  className?: string
}) {
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  if (!branches.length) return null
  if (branches.length === 1) {
    return <SoleBranchLabel name={branches[0].name} label={word(t, 'branch', 'Branch')} className={`max-w-[9rem] text-xs font-normal text-gray-500 dark:text-gray-400 ${className}`} />
  }
  const ids = branchPickIds(value, branches.map((entry) => entry.id))
  const allLabel = word(t, 'all_branches', 'All Branches')
  const label = !ids.length ? allLabel
    : ids.length === 1 ? branches.find((branch) => branch.id === ids[0])?.name || allLabel
      : word(t, 'branch_pick_count', '{n} branches').replace('{n}', String(ids.length))
  return (
    <span ref={wrapRef} data-branch-pick="chip" className={`inline-flex min-w-0 shrink-0 ${className}`}>
      <LazyPortalMenu
        align="auto"
        menuClassName="w-56 max-w-[calc(100vw-1rem)]"
        trigger={(
          <button
            type="button"
            aria-label={`${word(t, 'branch', 'Branch')}: ${label}`}
            className={`relative inline-flex h-8 max-w-[11rem] items-center gap-1 rounded-lg border px-2 text-xs font-semibold leading-relaxed before:absolute before:-inset-y-1.5 before:inset-x-0 before:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 ${ids.length ? 'border-primary-600 text-primary-700 dark:text-primary-300' : 'border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'}`}
          >
            <span className="detail-scroll-text min-w-0">{label}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
          </button>
        )}
        content={({ closeMenu }) => (
          <BranchPickList
            branches={branches}
            value={ids}
            onChange={onChange}
            allLabel={allLabel}
            closeMenu={closeMenu}
            focusTrigger={() => (wrapRef.current?.querySelector('button') as HTMLButtonElement | null)?.focus()}
          />
        )}
      />
    </span>
  )
}
