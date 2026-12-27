// The customer or supplier choices of a Filters panel. A shop can have thousands of names, so this draws a short list: a search box,
// All, the picked names, then the first matches, and a line that says how many there are when it shows fewer.
import { useState } from 'react'
import Check from 'lucide-react/dist/esm/icons/check.js'
import Search from 'lucide-react/dist/esm/icons/search.js'
import type { FilterSection } from '../shared/FilterMenu'
import { togglePick } from '../../utils/filterPicks.ts'

type TranslateFn = (key: string) => string | undefined
export type NameChoice = { value: string; label: string }

const NAMES_SHOWN = 50
// The Worker refuses more choices than this (cloudflare/src/lib/filterPicks.ts).
const NAMES_PICKED_MAX = 50

const word = (t: TranslateFn, key: string, fallback: string): string => {
  const value = t(key)
  return value && value !== key ? value : fallback
}
const count = (value: number): string => value.toLocaleString('en-US')

/** "50 of 1,234. Type to find others." */
export function shownOfText(t: TranslateFn, shown: number, total: number): string {
  return word(t, 'names_shown_of', '{shown} of {total}. Type to find others.').replace('{shown}', count(shown)).replace('{total}', count(total))
}

const ROW_CLASS = 'flex min-h-7 w-full items-center gap-2 rounded-lg px-2 text-left text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-500 disabled:opacity-50 dark:text-slate-200 dark:hover:bg-slate-700 [@media(pointer:coarse)]:min-h-10'

/** The label each name was listed with, so a picked name keeps it after a later list no longer holds it. */
export function useNameLabels(): Map<string, string> {
  return useState(() => new Map<string, string>())[0]
}

type NamePickListProps = {
  name: string
  choices: NameChoice[]
  picks: string[]
  onChange: (next: string[]) => void
  t: TranslateFn
  labels: Map<string, string>
}

export default function NamePickList({ name, choices, picks, onChange, t, labels }: NamePickListProps) {
  const [query, setQuery] = useState('')
  // Picked names come first when the list is opened; after that a row stays where it is, so it does not leave the finger.
  const [first] = useState(() => picks)
  const needle = query.trim().toLowerCase()
  const named = (value: string): NameChoice => ({ value, label: labels.get(value) ?? '…' })
  const pickedSet = new Set(picks)
  const firstSet = new Set(first)
  const matches = choices.filter((choice) => !firstSet.has(choice.value) && (!needle || choice.label.toLowerCase().includes(needle)))
  const shown = matches.slice(0, NAMES_SHOWN)
  // A picked name the rows below do not reach stands on top, so it can always be taken off.
  const reached = new Set([...first, ...shown.map((choice) => choice.value)])
  const top = [...first, ...picks.filter((value) => !reached.has(value))].map(named)
  const full = picks.length >= NAMES_PICKED_MAX

  const row = (choice: NameChoice, active: boolean) => (
    <button
      key={choice.value}
      type="button"
      role="option"
      aria-selected={active}
      data-filter-choice={choice.value}
      disabled={full && !active}
      title={choice.label}
      className={ROW_CLASS}
      onClick={() => onChange(togglePick(picks, choice.value))}
    >
      <span
        data-filter-tick=""
        aria-hidden="true"
        className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border ${active ? 'border-primary-600 bg-primary-600 text-white' : 'border-slate-400 dark:border-slate-500'}`}
      >
        {active ? <Check className="h-3 w-3" /> : null}
      </span>
      <span className="min-w-0 flex-1 break-words py-1">{choice.label}</span>
    </button>
  )

  return (
    <div className="min-w-0">
      <label className="relative mb-1.5 block">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" aria-hidden="true" />
        <input
          type="text"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label={name}
          placeholder={`${word(t, 'search', 'Search')}...`}
          className="min-h-9 w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-2 text-xs text-slate-700 outline-none transition focus:border-primary-300 focus:ring-2 focus:ring-primary-500 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 [@media(pointer:coarse)]:min-h-10"
        />
      </label>
      <div className="max-h-56 overflow-y-auto rounded-lg" role="listbox" aria-label={name} aria-multiselectable="true">
        <button
          type="button"
          role="option"
          aria-selected={!picks.length}
          data-filter-choice="all"
          className={`${ROW_CLASS} ${picks.length ? '' : 'bg-primary-50 text-primary-800 dark:bg-primary-900/30 dark:text-primary-300'}`}
          onClick={() => onChange([])}
        >
          <span className="min-w-0 flex-1">{word(t, 'all', 'All')}</span>
        </button>
        {top.map((choice) => row(choice, pickedSet.has(choice.value)))}
        {shown.map((choice) => row(choice, pickedSet.has(choice.value)))}
        {needle && !matches.length ? <div className="px-2 py-3 text-center text-xs text-slate-400">{word(t, 'noMatches', 'No matches')}</div> : null}
      </div>
      {matches.length > shown.length ? <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{shownOfText(t, shown.length, matches.length)}</p> : null}
      {full ? <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">{word(t, 'filter_picks_limit', 'Up to {limit} choices.').replace('{limit}', String(NAMES_PICKED_MAX))}</p> : null}
    </div>
  )
}

/** A Filters row for names: the value reads "All", the one name, or "first +N". */
export function nameFilterSection(input: { id: string; label: string; choices: NameChoice[]; picks: string[]; onChange: (next: string[]) => void; t: TranslateFn; labels: Map<string, string> }): FilterSection {
  const { id, label, choices, picks, onChange, t, labels } = input
  for (const choice of choices) labels.set(choice.value, choice.label)
  const first = picks.length ? labels.get(picks[0]) ?? '…' : word(t, 'all', 'All')
  return {
    id,
    label,
    active: picks.length > 0,
    summary: picks.length > 1 ? `${first} +${picks.length - 1}` : first,
    render: () => <NamePickList name={label} choices={choices} picks={picks} onChange={onChange} t={t} labels={labels} />,
  }
}
