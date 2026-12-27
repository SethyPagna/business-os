// The controls side of the wide layout (from 1280 px): dates, presets, the report list, the filters, and at the foot
// the export button (drawn here by the report, through `exportRef`) and Reset.
import { useState, type ReactNode } from 'react'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import RotateCcw from 'lucide-react/dist/esm/icons/rotate-ccw.js'
import { Button } from '../../shared/kit'
import type { StatsPresetKey } from '../../shared/statsStripPresets.ts'
import ReportFilterRows, { type ReportFilterRow } from './ReportFilterRows.tsx'
import type { ReportViewDef, ReportViewId } from './reportModel.ts'
import type { Tr } from './reportTypes.ts'

// Shown at once; the other nine open under "More ranges".
const FIRST_PRESETS: readonly StatsPresetKey[] = ['today', 'yesterday', '7d', '30d', 'month', 'last_month']

export interface ReportSideProps {
  tr: Tr
  rangePicker: ReactNode
  presets: Array<{ id: StatsPresetKey; label: string }>
  selectedPreset: StatsPresetKey | null
  onPreset: (id: StatsPresetKey) => void
  views: ReportViewDef[]
  viewId: ReportViewId | null
  onView: (id: ReportViewId) => void
  search: ReactNode
  filterRows: ReportFilterRow[]
  onReset: () => void
  resetDisabled: boolean
  exportRef: (element: HTMLElement | null) => void
}

export default function ReportSide(p: ReportSideProps) {
  const [moreOpen, setMoreOpen] = useState(false)
  const showAll = moreOpen || (!!p.selectedPreset && !FIRST_PRESETS.includes(p.selectedPreset))
  const first = FIRST_PRESETS.flatMap((id) => p.presets.filter((preset) => preset.id === id))
  const others = p.presets.filter((preset) => !FIRST_PRESETS.includes(preset.id))
  const chip = (preset: { id: StatsPresetKey; label: string }) => (
    <button key={preset.id} type="button" className="reports-side-preset" aria-pressed={p.selectedPreset === preset.id} onClick={() => p.onPreset(preset.id)}>
      {preset.label}
    </button>
  )
  return (
    <aside className="reports-side report-segment" data-reports-side="" aria-label={p.tr('filters', 'Filters')}>
      <div className="reports-side-scroll">
        {p.rangePicker}
        <div className="reports-side-presets" role="group" aria-label={p.tr('quick_range', 'Quick range')} data-reports-side-presets="">
          {first.map(chip)}
          <button type="button" className="reports-side-preset reports-side-more" aria-expanded={showAll} onClick={() => setMoreOpen((open) => !open)}>
            {p.tr('rpt_more_ranges', 'More ranges')}
            <ChevronDown className={`h-3 w-3 shrink-0 ${showAll ? 'rotate-180' : ''}`} aria-hidden="true" />
          </button>
          {showAll ? others.map(chip) : null}
        </div>
        <h3 className="reports-side-heading">{p.tr('reports', 'Reports')}</h3>
        <nav className="reports-side-list" aria-label={p.tr('reports', 'Reports')} data-reports-list="">
          {p.views.map((view) => (
            <button key={view.id} type="button" className="reports-side-item" aria-current={p.viewId === view.id ? 'page' : undefined} onClick={() => p.onView(view.id)}>
              {p.tr(view.labelKey, view.fallback)}
            </button>
          ))}
        </nav>
        {p.search}
        <h3 className="reports-side-heading">{p.tr('filters', 'Filters')}</h3>
        <ReportFilterRows rows={p.filterRows} tr={p.tr} />
      </div>
      <div className="reports-side-foot">
        <span ref={p.exportRef} className="reports-side-export" />
        <Button variant="secondary" className="reports-side-reset" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={p.onReset} disabled={p.resetDisabled}>
          {p.tr('reset', 'Reset')}
        </Button>
      </div>
    </aside>
  )
}
