// The report filters in the shared filter look: the name at the left, the chosen value at the right, the choices
// opening under the value. The choices are FilterMenu's own list; only the row around it is drawn here.
import { useState } from 'react'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import { SectionOptionList, type FilterOption } from '../../shared/FilterMenu.tsx'
import type { Tr } from './reportTypes.ts'

export interface ReportFilterRow {
  id: string
  label: string
  /** An option with id '' is the row's "All". */
  options: FilterOption[]
}

export default function ReportFilterRows({ rows, tr }: { rows: ReportFilterRow[]; tr: Tr }) {
  const [openId, setOpenId] = useState<string | null>(null)
  return (
    <div className="min-w-0 space-y-1">
      {rows.map((row) => {
        const open = openId === row.id
        const chosen = row.options.find((option) => option.active)
        const value = chosen?.id === '' ? tr('all', 'All') : String(chosen?.label ?? '')
        const changed = chosen !== row.options[0]
        return (
          <div
            key={row.id}
            data-reports-side-row={row.id}
            className={`[display:grid] grid-cols-[6.5rem_minmax(0,1fr)] items-start gap-x-2 gap-y-1 rounded-xl px-2 py-1 ring-1 transition-colors ${
              open
                ? 'bg-white ring-primary-200 dark:bg-slate-900 dark:ring-primary-700/60'
                : 'bg-slate-50 ring-slate-100 dark:bg-slate-800 dark:ring-slate-700'
            }`}
          >
            <span className="col-start-1 row-start-1 min-w-0 break-words py-1.5 text-xs font-semibold text-gray-600 dark:text-gray-300 [@media(pointer:coarse)]:py-2">
              {row.label}
            </span>
            <button
              type="button"
              onClick={() => setOpenId(open ? null : row.id)}
              aria-expanded={open}
              aria-label={`${row.label}: ${value}`}
              title={value}
              data-filter-value={row.id}
              className={`col-start-2 row-start-1 flex min-h-8 w-full min-w-0 items-center justify-between gap-1.5 rounded-lg border border-slate-200 bg-white px-2 text-left text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 dark:border-slate-600 dark:bg-slate-800 [@media(pointer:coarse)]:min-h-9 ${
                changed ? 'text-primary-700 dark:text-primary-300' : 'text-slate-600 dark:text-slate-300'
              }`}
            >
              <span className="min-w-0 break-words py-1">{value}</span>
              <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
            </button>
            {open ? (
              <div className="col-start-2 min-w-0">
                <SectionOptionList options={row.options} name={row.label} />
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
