// ReportOptionsFold -- THE filter menu for the Reports surface below the two-sided width: branch, status and payment
// (when the report uses them), display style and currency, each one row with the name at the left and the value at
// the right. One Reset clears the whole menu, including the explicit display-style choice.
import type { RefObject } from 'react'
import RotateCcw from 'lucide-react/dist/esm/icons/rotate-ccw.js'
import { Fold, IconButton } from '../../shared/kit'
import ReportFilterRows, { type ReportFilterRow } from './ReportFilterRows.tsx'
import type { Tr } from './reportTypes.ts'

export interface ReportOptionsFoldProps {
  open: boolean
  onClose: () => void
  anchorRef: RefObject<HTMLElement | null>
  onReset: () => void
  tr: Tr
  rows: ReportFilterRow[]
  /** True when BOTH the filters and the options are at their defaults. */
  resetDisabled?: boolean
}

export default function ReportOptionsFold({ open, onClose, anchorRef, onReset, tr, rows, resetDisabled }: ReportOptionsFoldProps) {
  return (
    <Fold
      open={open}
      onClose={onClose}
      anchorRef={anchorRef}
      className="reports-fold-panel reports-filter-fold"
      title={tr('filters', 'Filters')}
      actions={
        <IconButton label={tr('reset', 'Reset')} variant="ghost" className="!h-8 !w-8" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={onReset} disabled={resetDisabled} />
      }
    >
      <div className="reports-filter-grid" data-reports-fold="" data-reports-filter="">
        <ReportFilterRows rows={rows} tr={tr} />
      </div>
    </Fold>
  )
}
