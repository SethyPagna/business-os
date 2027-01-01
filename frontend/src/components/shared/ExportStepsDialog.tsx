import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Modal from './Modal'
import StatsRangeRow from './StatsRangeRow'
import type { ExportRange } from './ExportRangeDialog'
import type { ExportFormat } from './ExportOptionsDialog'
import {
  loadRememberedColumns,
  openPrintExport,
  projectExportRows,
  saveRememberedColumns,
  type ExportColumn,
} from '../../utils/exportOptions.ts'
import { exportIsCut, exportRangeSuffix, exportRangeText, type ExportAnswer, type ExportRequest } from '../../utils/exportSteps.ts'
import { useIsCompactViewport } from '../../utils/useViewport.ts'

type TranslateFn = (key: string) => string | undefined
type StepId = 'what' | 'dates' | 'columns' | 'file' | 'check'

export interface ExportSource {
  id: string
  label: string
  /** The rows follow a time, so the dates are asked. */
  dated?: boolean
  /** How many rows it holds, when the page already knows. */
  count?: number | null
  /** What this choice leaves out or follows, in the page's words: the filters in force, or "only the rows of this page". */
  detail?: string
  /** The start of this choice's file name, in place of the window's, so a part never passes for the whole. */
  fileName?: string
  /** The dates a choice without a dates step holds; they end its file name. */
  fileRange?: ExportRange
  /** Every row of the choice, with the total the server counted. The window saves nothing when fewer rows than that arrive. */
  load: (request: ExportRequest) => Promise<ExportAnswer>
}

interface ExportStepsDialogProps {
  title: string
  fileBaseName: string
  sources: ExportSource[]
  columns: ExportColumn[]
  /** For a window whose choices each stand for several columns of the file: what is left of the rows. */
  project?: (rows: Array<Record<string, unknown>>, picked: ReadonlySet<string>) => Array<Record<string, unknown>>
  rememberKey: string
  /** The dates the page shows; the dates step starts there. */
  pageRange?: ExportRange
  showTime?: boolean
  /** The hours belong to the first and last day of one unbroken time, as on the page. */
  continuous?: boolean
  t: TranslateFn
  onClose: () => void
  notify?: (message: string, tone?: string) => void
  /** Asked again right before the file is made. */
  canExport: () => boolean
}

type Read =
  | { key: string; state: 'loading'; loaded: number; total: number }
  | { key: string; state: 'ready' | 'cut'; rows: Array<Record<string, unknown>>; total: number; at: number; stillCurrent?: () => boolean }
  | { key: string; state: 'failed'; message: string }

const FORMATS: Array<{ id: ExportFormat; key: string; hintKey: string; fallback: string; hint: string }> = [
  { id: 'xlsx', key: 'export_format_excel', hintKey: 'export_format_excel_hint', fallback: 'Excel', hint: '.xlsx' },
  { id: 'csv', key: 'export_format_csv', hintKey: 'export_format_csv_hint', fallback: 'CSV', hint: '.csv' },
  { id: 'pdf', key: 'export_format_pdf', hintKey: 'export_format_pdf_hint', fallback: 'PDF', hint: 'PDF' },
]

/** Rows read longer ago than this are read again before they are saved. */
const FRESH_MS = 5 * 60_000
/** A print view of more rows than this can stop a phone; Excel and CSV hold any number. */
const PRINT_ROWS_MAX = 5_000

const CHOICE_CLASS = 'flex min-h-10 w-full min-w-0 items-center justify-between gap-3 rounded-md border px-3 py-1.5 text-left text-sm'
const choiceTone = (on: boolean) => (on
  ? 'border-blue-600 bg-blue-50 text-slate-900 dark:border-blue-500 dark:bg-blue-950/40 dark:text-white'
  : 'border-slate-200 bg-white text-slate-700 hover:border-slate-400 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200')

/**
 * One export window in steps: what, dates, columns, file, check. Each step stands as a row, its name left and its choice right; a
 * step with a single answer is left out. The rows are read when the check step opens, so the number shown there is the number in
 * the file. When fewer rows arrive than the server counted, no file is saved.
 */
export default function ExportStepsDialog({
  title, fileBaseName, sources, columns: givenColumns, project, rememberKey,pageRange, showTime = false, continuous = false, t, onClose, notify, canExport,
}: ExportStepsDialogProps) {
  const tr = (key: string, fallback: string): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }
  const compact = useIsCompactViewport()
  const mountedRef = useRef(true)
  const canExportRef = useRef(canExport)
  canExportRef.current = canExport
  const allowed = () => mountedRef.current && canExportRef.current()
  // The file is written by column name, so two equal names would become one column.
  const columns = useMemo(() => {
    const seen = new Map<string, number>()
    return givenColumns.map((column) => {
      const times = (seen.get(column.label) ?? 0) + 1
      seen.set(column.label, times)
      return times === 1 ? column : { ...column, label: `${column.label} (${times})` }
    })
  }, [givenColumns])
  const defaults = useMemo(() => new Set(columns.filter((column) => column.defaultSelected !== false).map((column) => column.key)), [columns])
  const [sourceId, setSourceId] = useState(sources[0]?.id ?? '')
  const [range, setRange] = useState<ExportRange>(() => ({ startDate: '', endDate: '', startTime: '', endTime: '', ...pageRange }))
  const pageDates = useRef(exportRangeText(range))
  const [picked, setPicked] = useState<Set<string>>(() => loadRememberedColumns(rememberKey, columns) || new Set(defaults))
  const [format, setFormat] = useState<ExportFormat>('xlsx')
  const [read, setRead] = useState<Read | null>(null)
  const [saving, setSaving] = useState(false)
  const reading = useRef<AbortController | null>(null)
  const savingRef = useRef(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const movedRef = useRef(false)

  const source = sources.find((option) => option.id === sourceId) ?? sources[0]
  const steps: StepId[] = [...(sources.length > 1 ? ['what' as const] : []), ...(source?.dated ? ['dates' as const] : []), 'columns', 'file', 'check']
  const [wantedStep, setStep] = useState<StepId>(steps[0])
  const step = steps.includes(wantedStep) ? wantedStep : steps[0]
  const at = steps.indexOf(step)
  const pickedColumns = columns.filter((column) => picked.has(column.key))
  const readKey = JSON.stringify([source?.id, source?.dated ? range : null])
  const current = read?.key === readKey ? read : null

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false; reading.current?.abort() }
  }, [])
  // The choice went away on the page (its ticked rows were cleared): start again instead of quietly taking another one.
  const sourceGone = source !== undefined && source.id !== sourceId
  useEffect(() => {
    if (!sourceGone) return
    setSourceId(source.id)
    setStep(steps[0])
  }, [sourceGone])
  useEffect(() => {
    if (movedRef.current) panelRef.current?.focus()
  }, [step])

  const readRows = async () => {
    if (!source) return
    if (!allowed()) { onClose(); return }
    panelRef.current?.focus()
    reading.current?.abort()
    const controller = new AbortController()
    reading.current = controller
    const key = readKey
    setRead({ key, state: 'loading', loaded: 0, total: 0 })
    try {
      const answer = await source.load({
        range: source.dated ? range : null,
        signal: controller.signal,
        onProgress: (loaded, total) => { if (!controller.signal.aborted) setRead({ key, state: 'loading', loaded, total }) },
      })
      if (controller.signal.aborted) return
      setRead({ key, state: exportIsCut(answer) ? 'cut' : 'ready', rows: answer.rows, total: answer.total, at: Date.now(), stillCurrent: answer.stillCurrent })
    } catch (error) {
      if (controller.signal.aborted) return
      const { wordsKey, wordsTime } = (error || {}) as { wordsKey?: string; wordsTime?: string }
      const words = wordsKey ? tr(wordsKey, '').replace('{time}', wordsTime || '') : ''
      setRead({ key, state: 'failed', message: words || (error instanceof Error ? error.message : '') })
    }
  }

  const go = (next: StepId) => {
    movedRef.current = true
    setStep(next)
  }
  useEffect(() => {
    if (step === 'check' && !sourceGone && (!current || current.state === 'cut' || current.state === 'failed')) void readRows()
  }, [step, readKey])

  const togglePicked = (key: string) => setPicked((now) => {
    const next = new Set(now)
    if (!next.delete(key)) next.add(key)
    return next
  })

  const number = (value: number) => value.toLocaleString('en-US')
  const recordCount = (count: number) => (count === 1 ? tr('export_record_one', '1 record') : tr('export_record_count', '{count} records').replace('{count}', number(count)))
  const rangeText = exportRangeText(range) || tr('rpt_all_dates', 'All dates')
  const formatLabel = (id: ExportFormat) => { const entry = FORMATS.find((option) => option.id === id)!; return tr(entry.key, entry.fallback) }

  const tooManyToPrint = format === 'pdf' && current?.state === 'ready' && current.rows.length > PRINT_ROWS_MAX
  const save = async () => {
    if (savingRef.current || current?.state !== 'ready' || !current.rows.length || !pickedColumns.length || tooManyToPrint) return
    const stillCurrent = current.stillCurrent
    const held = () => allowed() && (stillCurrent?.() ?? true)
    if (!held()) { onClose(); return }
    if (Date.now() - current.at > FRESH_MS) { void readRows(); return }
    savingRef.current = true
    setSaving(true)
    try {
      const rows = project ? project(current.rows, picked) : projectExportRows(current.rows, columns, picked)
      const filename = `${source?.fileName || fileBaseName}-${exportRangeSuffix(source?.dated ? range : source?.fileRange ?? null)}`
      if (format === 'csv') {
        const { downloadCSV } = await import('../../utils/csv.ts')
        if (!held()) return
        downloadCSV(`${filename}.csv`, rows)
      } else if (format === 'xlsx') {
        const { downloadXLSX } = await import('../../utils/xlsxExport.ts')
        if (!held()) return
        downloadXLSX(`${filename}.xlsx`, rows)
      } else {
        // The print page asks again after this window has closed: it is given the right and the read's own check, not "is the window open".
        const opened = openPrintExport({
          title,
          subtitle: [source?.dated ? rangeText : '', source?.detail || '', recordCount(rows.length)].filter(Boolean).join(' · '),
          headers: project ? Object.keys(rows[0]) : pickedColumns.map((column) => column.label),
          rows,
        }, () => canExportRef.current() && (stillCurrent?.() ?? true))
        if (!opened) {
          notify?.(tr('export_popup_blocked', 'The print view was blocked — allow pop-ups for this site and try again.'), 'error')
          return
        }
      }
      saveRememberedColumns(rememberKey, picked)
      onClose()
    } catch (error) {
      notify?.(error instanceof Error && error.message ? error.message : tr('export_stopped', 'Export stopped. No file was saved.'), 'error')
    } finally {
      savingRef.current = false
      if (mountedRef.current) setSaving(false)
    }
  }

  const names: Record<StepId, string> = {
    what: tr('export_scope_label', 'What to export'),
    dates: tr('export_step_dates', 'Dates'),
    columns: tr('export_columns', 'Columns'),
    file: tr('job_current_file', 'File'),
    check: tr('export_step_check', 'Check'),
  }
  const values: Record<StepId, string> = {
    what: source?.label ?? '',
    dates: rangeText,
    columns: `${pickedColumns.length} / ${columns.length}`,
    file: formatLabel(format),
    check: current?.state === 'ready' ? recordCount(current.rows.length) : '',
  }

  const checkText = (): string => {
    if (!current || current.state === 'loading') {
      return current?.total
        ? tr('export_reading_count', 'Reading {loaded} of {total}').replace('{loaded}', number(current.loaded)).replace('{total}', number(current.total))
        : tr('loading', 'Loading...')
    }
    if (current.state === 'ready') {
      if (!current.rows.length) return tr('no_data_to_export', 'No data to export')
      return tooManyToPrint ? tr('export_print_too_many', 'PDF holds up to {max} records. Choose Excel or CSV.').replace('{max}', number(PRINT_ROWS_MAX)) : values.check
    }
    if (current.state === 'cut' && current.rows.length < current.total) {
      return tr('export_cut', 'Only {loaded} of {total} records arrived. No file was saved.').replace('{loaded}', number(current.rows.length)).replace('{total}', number(current.total))
    }
    return [current.state === 'failed' ? current.message : '', tr('export_stopped', 'Export stopped. No file was saved.')].filter(Boolean).join(' ')
  }
  const readFailed = current?.state === 'cut' || current?.state === 'failed'
  const checkPanel = (): ReactNode => (
    <div className="min-w-0 text-sm text-slate-700 dark:text-slate-200">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p role="status" className={`min-w-0 flex-1 basis-48 ${readFailed || tooManyToPrint ? 'font-medium text-red-700 dark:text-red-300' : current?.state === 'ready' ? 'text-base font-semibold text-slate-900 dark:text-white' : ''}`}>{checkText()}</p>
        {readFailed ? <button type="button" className="btn-secondary min-h-10 shrink-0 px-3 py-1.5 text-sm" onClick={() => void readRows()}>{tr('try_again', 'Try again')}</button> : null}
      </div>
      {current?.state === 'ready' && source?.detail ? <p className="mt-1 break-words">{source.detail}</p> : null}
    </div>
  )

  const panels: Record<StepId, () => ReactNode> = {
    what: () => (
      <div className="space-y-1.5">
        {sources.map((option) => (
          <button key={option.id} type="button" aria-pressed={option.id === source?.id} onClick={() => setSourceId(option.id)} className={`${CHOICE_CLASS} ${choiceTone(option.id === source?.id)}`}>
            <span className="min-w-0">
              <span className="block font-medium">{option.label}</span>
              {option.detail ? <span className="block break-words text-xs text-slate-600 dark:text-slate-300">{option.detail}</span> : null}
            </span>
            {/* The page counted its own dates: with other dates chosen here, that number would be wrong. */}
            {option.count == null || (option.dated && exportRangeText(range) !== pageDates.current) ? null : <span className="shrink-0 tabular-nums">{number(option.count)}</span>}
          </button>
        ))}
      </div>
    ),
    dates: () => (
      <StatsRangeRow
        range={{ startDate: range.startDate, endDate: range.endDate, startTime: range.startTime || '', endTime: range.endTime || '' }}
        onRangeChange={(next) => setRange({ startDate: next.startDate || '', endDate: next.endDate || '', startTime: showTime ? next.startTime || '' : '', endTime: showTime ? next.endTime || '' : '' })}
        t={t}
        showTime={showTime}
        continuous={continuous}
        showPresets
        className="w-full min-w-0"
      />
    ),
    columns: () => (
      <div>
        <div className="mb-1 flex gap-2">
          <button type="button" className="btn-secondary min-h-10 px-3 py-1 text-sm" onClick={() => setPicked(new Set(columns.map((column) => column.key)))}>{tr('select_all', 'Select all')}</button>
          <button type="button" className="btn-secondary min-h-10 px-3 py-1 text-sm" onClick={() => setPicked(new Set(defaults))}>{tr('export_defaults', 'Defaults')}</button>
        </div>
        <div className="grid grid-cols-2 gap-x-2 overflow-y-auto sm:max-h-72 sm:grid-cols-3">
          {columns.map((column) => (
            <label key={column.key} className="flex min-h-10 min-w-0 cursor-pointer items-center gap-2 text-sm text-slate-800 dark:text-slate-100 sm:min-h-8">
              <input type="checkbox" className="h-4 w-4 shrink-0 rounded" checked={picked.has(column.key)} onChange={() => togglePicked(column.key)} />
              <span className="min-w-0 break-words">{column.label}</span>
            </label>
          ))}
        </div>
      </div>
    ),
    file: () => (
      <div className="space-y-1.5">
        {FORMATS.map((option) => (
          <button key={option.id} type="button" aria-pressed={format === option.id} onClick={() => setFormat(option.id)} className={`${CHOICE_CLASS} ${choiceTone(format === option.id)}`}>
            <span className="shrink-0 font-medium">{tr(option.key, option.fallback)}</span>
            <span className="min-w-0 text-right text-xs text-slate-600 dark:text-slate-300">{tr(option.hintKey, option.hint)}</span>
          </button>
        ))}
      </div>
    ),
    check: checkPanel,
  }

  const panel = (
    <div ref={panelRef} tabIndex={-1} role="group" aria-label={names[step]} data-export-panel={step} className="min-w-0 outline-none">
      {panels[step]()}
    </div>
  )
  const canGoOn = pickedColumns.length > 0

  return (
    <Modal title={title} onClose={onClose} size="lg" keyboard unsavedChanges="read-only">
      <div className={compact ? '' : 'flex min-h-72 gap-4'}>
        <ol className={compact ? 'divide-y divide-slate-200 dark:divide-slate-700' : 'w-60 shrink-0 divide-y divide-slate-200 border-r border-slate-200 pr-4 dark:divide-slate-700 dark:border-slate-700'}>
          {steps.map((id) => (
            <li key={id} data-export-step={id}>
              <button
                type="button"
                aria-current={id === step ? 'step' : undefined}
                disabled={id === 'check' && !canGoOn}
                onClick={() => { if (id !== step) go(id) }}
                className={`flex min-h-10 w-full min-w-0 items-center justify-between gap-3 py-1.5 text-left text-sm disabled:opacity-50 ${id === step ? 'font-semibold text-blue-700 dark:text-blue-300' : 'text-slate-700 dark:text-slate-200'}`}
              >
                <span className="shrink-0">{names[id]}</span>
                <span className="min-w-0 break-words text-right font-normal text-slate-600 dark:text-slate-300">{values[id]}</span>
              </button>
              {compact && id === step ? <div className="pb-3">{panel}</div> : null}
            </li>
          ))}
        </ol>
        {compact ? null : <div className="min-w-0 flex-1">{panel}</div>}
      </div>
      <div className="mt-3 flex items-center justify-between gap-2 border-t border-slate-200 pt-3 dark:border-slate-700">
        {at > 0
          ? <button type="button" className="btn-secondary min-h-10 px-4 text-sm" onClick={() => go(steps[at - 1])}>{tr('back', 'Back')}</button>
          : <span />}
        {step === 'check' ? (
          <button key="export" type="button" className="btn-primary min-h-10 px-5 text-sm" disabled={saving || current?.state !== 'ready' || !current.rows.length || tooManyToPrint} onClick={() => void save()}>
            {saving ? tr('exporting', '⏳ Exporting…') : tr('export', 'Export')}
          </button>
        ) : (
          <button key="next" type="button" className="btn-primary min-h-10 px-5 text-sm" disabled={!canGoOn && steps[at + 1] === 'check'} onClick={() => go(steps[at + 1])}>{tr('next', 'Next')}</button>
        )}
      </div>
      {canGoOn ? null : <p role="alert" className="mt-2 text-sm font-medium text-red-700 dark:text-red-300">{tr('export_pick_columns', 'Pick at least one column.')}</p>}
    </Modal>
  )
}
