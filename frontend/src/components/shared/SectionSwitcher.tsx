import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import RailMore from './kit/RailMore.tsx'
import { useRailFold } from './kit/railFold.ts'

type SectionOption = {
  value: string
  label: ReactNode
  hint?: string
}

type SectionSwitcherProps = {
  options?: Array<SectionOption | null | undefined | false>
  value?: string
  onChange?: (value: string) => void
  storageKey?: string
  shouldRestoreStoredValue?: (value: string) => boolean
  className?: string
  label?: ReactNode
  /** Said with the "..." button of a folded row when the row has no caption. Not drawn. */
  name?: string
}

function readStoredSection(storageKey: string, fallback: string): string {
  if (!storageKey || typeof window === 'undefined') return fallback
  try {
    return window.localStorage.getItem(storageKey) || fallback
  } catch {
    return fallback
  }
}

export default function SectionSwitcher({
  options = [],
  value = 'all',
  onChange,
  storageKey = '',
  shouldRestoreStoredValue,
  className = '',
  label = 'Sections',
  name = '',
}: SectionSwitcherProps) {
  const safeOptions = useMemo(() => {
    const normalized = Array.isArray(options) ? options.filter(Boolean) as SectionOption[] : []
    const hasAll = normalized.some((option) => option.value === 'all')
    return hasAll ? normalized : [{ value: 'all', label: 'All' }, ...normalized]
  }, [options])
  const [internalValue, setInternalValue] = useState(() => readStoredSection(storageKey, value || 'all'))
  const activeValue = onChange ? value : internalValue
  const { rowRef, moreRef, hidden, folds } = useRailFold('')

  useEffect(() => {
    if (!storageKey || typeof window === 'undefined') return
    const stored = readStoredSection(storageKey, value || 'all')
    const canRestoreStoredValue = !shouldRestoreStoredValue || shouldRestoreStoredValue(stored)
    if (stored && canRestoreStoredValue && stored !== activeValue && safeOptions.some((option) => option.value === stored)) {
      if (onChange) onChange(stored)
      else setInternalValue(stored)
    }
    // Only hydrate when the storage key/options change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey, safeOptions])

  const selectValue = (nextValue: string) => {
    const safeValue = safeOptions.some((option) => option.value === nextValue) ? nextValue : 'all'
    if (storageKey && typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(storageKey, safeValue)
      } catch {
        // Ignore private-mode storage failures; section navigation still works in memory.
      }
    }
    if (onChange) onChange(safeValue)
    else setInternalValue(safeValue)
  }

  return (
    <div className={`section-switcher max-w-full min-w-0 pb-1 ${className}`}>
      <div ref={rowRef} className="flex min-w-0 flex-nowrap items-center gap-1 rounded-xl border border-slate-200 bg-white p-1 text-xs shadow-sm dark:border-slate-700 dark:bg-slate-900 lg:flex-wrap">
        {label ? <span data-rail-label="" className="sr-only font-semibold text-slate-400 dark:text-slate-500 lg:not-sr-only lg:w-auto lg:px-2 lg:py-1">{label}</span> : null}
        {safeOptions.map((option) => (
          <button
            key={option.value}
            type="button"
            className={`min-h-11 flex-auto whitespace-nowrap lg:flex-none rounded-lg px-3 py-2 text-center font-semibold leading-snug transition sm:min-h-10 sm:py-0 lg:min-h-8 ${activeValue === option.value ? 'bg-slate-950 text-white dark:bg-white dark:text-slate-950' : 'text-slate-600 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'}`}
            title={option.hint || (typeof option.label === 'string' ? option.label : undefined)}
            aria-pressed={activeValue === option.value}
            onClick={() => selectValue(option.value)}
          >
            {option.label}
          </button>
        ))}
        {folds ? <RailMore moreRef={moreRef} hidden={hidden} rowLabel={name || (typeof label === 'string' ? label : undefined)} className="inline-flex h-11 min-w-11 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800 sm:h-10" /> : null}
      </div>
    </div>
  )
}
