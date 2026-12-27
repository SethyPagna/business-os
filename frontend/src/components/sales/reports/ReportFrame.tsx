// ReportFrame -- the one section shell every Reports view renders inside:
// kit SectionHeader (title + count + the view's own controls on
// the title row, ml-auto) and the text summary line under it ("N sales |
// Revenue $X | Profit $Y" -- the app's no-stat-tiles convention), then the
// body. Also home to useReportData, the small load/reload hook the views
// share so loading, error and retry look identical everywhere.
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import { Button, SectionHeader } from '../../shared/kit'
import ChipRail from '../../shared/kit/ChipRail.tsx'
import Sentences from '../../shared/Sentences.tsx'
import { loadErrorClass } from '../../../api/readBudgetShed.ts'
import { ReportSlotsContext } from './reportSlots.ts'

export interface ReportFrameProps {
  title: ReactNode
  /** Page controls drawn at the right of the title (Filters, Show). */
  titleControl?: ReactNode
  hint?: { text: string; label: string } | null
  /** The one overflow action that completes the four-control title row. */
  menuAction?: ReactNode
  /** View-specific chips/history live below the title row without crowding it. */
  secondaryActions?: ReactNode
  /** Accessible name of the secondary row (already translated); the row is the shared ChipRail. */
  secondaryLabel?: string
  /** The " | "-joined summary string (may be empty while loading). */
  summary?: string
  /** Secondary summary line (e.g. the previous period) -- muted. */
  summaryNote?: string
  error?: string | null
  onRetry?: () => void
  retryLabel?: string
  children: ReactNode
  className?: string
}

export default function ReportFrame({ title, titleControl, menuAction, secondaryActions, secondaryLabel = '', summary, summaryNote, error, onRetry, retryLabel = 'Retry', children, className = '' }: ReportFrameProps) {
  const slots = useContext(ReportSlotsContext)
  const [titleColumns, setTitleColumns] = useState<HTMLElement | null>(null)
  const columns = slots.windowed ? slots.columns : titleColumns
  const inner = useMemo(() => ({ columns, windowed: slots.windowed }), [columns, slots.windowed])
  const exportButton = menuAction ? <span className="reports-frame-menu">{menuAction}</span> : null
  return (
    // Every report view is ONE segment, bordered on all four sides -- the
    // shared .report-segment class in reports-surface.css, applied here so no
    // view has to (and none can drift out of) the treatment.
    <section className={['report-segment min-w-0 space-y-1.5', className].join(' ').trim()}>
      {/* Report explanations remain available to exports and future detail
          surfaces, but the title row intentionally has no separate Info
          trigger. The title is plain text, the same name as in the report list;
          in a report window the window's own header is that title row. */}
      {slots.windowed ? null : (
        <SectionHeader
          className="reports-frame-header"
          title={title}
          actions={<>{titleControl}{slots.exportSlot === undefined ? exportButton : null}<span ref={setTitleColumns} className="reports-columns-slot" /></>}
        />
      )}
      {slots.exportSlot && exportButton ? createPortal(exportButton, slots.exportSlot) : null}
      {secondaryActions ? <ChipRail label={secondaryLabel}>{secondaryActions}</ChipRail> : null}
      {summary ? (
        <p className="min-w-0 text-[length:var(--ui-size-meta)] leading-5 text-[var(--ui-ink-2)] [font-variant-numeric:tabular-nums]" data-report-summary="">
          {summary}
          {summaryNote ? <span className="ml-1 text-[var(--ui-ink-3)]">({summaryNote})</span> : null}
        </p>
      ) : null}
      {error ? (
        <div className={`${loadErrorClass(error)} flex items-center gap-2`}>
          {/* An error message is prose, not a name: it WRAPS (grow down, the
              app's rule for space) instead of losing its tail to an ellipsis.
              A truncated failure reason is the one string a user has to read
              in full before pressing Retry. */}
          <span className="min-w-0 flex-1 whitespace-normal break-words"><Sentences text={error} /></span>
          {onRetry ? <Button size="sm" variant="secondary" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={onRetry}>{retryLabel}</Button> : null}
        </div>
      ) : null}
      <ReportSlotsContext.Provider value={inner}>{children}</ReportSlotsContext.Provider>
    </section>
  )
}

export interface ReportDataState<T> {
  data: T | null
  loading: boolean
  error: string | null
  reload: () => void
}

/**
 * Load `loader()` whenever `depsKey` changes; stale responses (an older
 * request resolving after a newer one) are dropped. `enabled=false` clears
 * the data (e.g. the view has no permission).
 */
export function useReportData<T>(loader: () => Promise<T>, depsKey: string, enabled = true): ReportDataState<T> {
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState<boolean>(enabled)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  // A new render scope hides prior results before the passive effect runs.
  // Identity also distinguishes A -> B -> A and disable/re-enable cycles.
  const scopeRef = useRef({ depsKey, enabled, tick })
  if (scopeRef.current.depsKey !== depsKey || scopeRef.current.enabled !== enabled || scopeRef.current.tick !== tick) {
    scopeRef.current = { depsKey, enabled, tick }
  }
  const scope = scopeRef.current
  const [resultScope, setResultScope] = useState<typeof scope | null>(null)
  const seq = useRef(0)
  const loaderRef = useRef(loader)
  loaderRef.current = loader

  useEffect(() => {
    const mine = ++seq.current
    const isCurrent = () => seq.current === mine && scopeRef.current === scope
    if (!enabled) {
      setData(null)
      setLoading(false)
      setError(null)
      return
    }
    setResultScope(scope)
    setData(null)
    setLoading(true)
    setError(null)
    const load = loaderRef.current
    Promise.resolve()
      .then(() => isCurrent() ? load() : undefined)
      .then((result) => {
        if (!isCurrent()) return
        setData(result as T)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!isCurrent()) return
        setError(err instanceof Error ? err.message : String(err))
        setLoading(false)
      })
    return () => { seq.current += 1 }
  }, [scope, enabled])

  const reload = useCallback(() => {
    seq.current += 1
    setTick((n) => n + 1)
  }, [])
  const current = enabled && resultScope === scope
  return { data: current ? data : null, loading: enabled && (!current || loading), error: current ? error : null, reload }
}
