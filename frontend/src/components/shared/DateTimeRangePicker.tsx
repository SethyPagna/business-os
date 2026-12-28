import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import ArrowRight from 'lucide-react/dist/esm/icons/arrow-right.js'
import CalendarDays from 'lucide-react/dist/esm/icons/calendar-days.js'
import ChevronLeft from 'lucide-react/dist/esm/icons/chevron-left.js'
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.js'
import ChevronsLeft from 'lucide-react/dist/esm/icons/chevrons-left.js'
import ChevronsRight from 'lucide-react/dist/esm/icons/chevrons-right.js'
import X from 'lucide-react/dist/esm/icons/x.js'
import AppSelect from './AppSelect'
import ChipRail, { RailChip } from './kit/ChipRail.tsx'
import DateEntryInput, { TimeEntryInput } from './DateEntryInput.tsx'
import { useDialogKeyboard } from './useDialogKeyboard.ts'
import { rangeTriggerEndpoints, type TriggerEndpoint } from './dateRangeTriggerText.ts'
import { activeStatsPreset, statsPresetRange, STATS_PRESETS, type StatsPresetKey } from './statsStripPresets.ts'

// X1 (Part 395), redesigned Aug 30 per user direction (twice): a compact
// trigger pill, and a panel laid out as two ENDPOINT BOXES
// (Start | → | End), each holding a large editable DD/MM/YYYY date with its
// own month + year selects underneath -- replacing both the old chip strips
// AND the first redesign's separate manual-input row + label/select rows.
// The box whose date the next calendar click will set carries a blue ring
// (the day-click start→end alternation, made visible); clicking a box moves
// that focus. Below: an optional 24-hour HH:MM–HH:MM time row and a Mon-first
// calendar range grid with its own ‹ month › navigation. Closed by the red
// ✕ or an outside click.
//
// The trigger pill never spells out the words "Start Date"/"End Date"
// (user, Aug 31): it always reads DD/MM/YYYY → DD/MM/YYYY -- the literal
// display format as a placeholder when empty, the real dates once picked.
// A surface that filters by time (`showTime`) shows each endpoint's own
// 24-hour time beside its date on the same line (DD/MM/YYYY HH:MM → ...), so
// the button always says which hours it covers; times are still edited inside
// the panel. See dateRangeTriggerText.ts.
//
// Times are entered and shown in 24-hour HH:MM on purpose. The native
// <input type="time"> was dropped because it renders 12-hour AM/PM under the
// pinned en-US locale, which fights the app-wide 24-hour convention; the row
// is now a pair of plain HH:MM text fields normalized to 24-hour on commit.
//
// The month + year selects in the calendar header are AppSelects whose menu
// is portaled to <body>. The panel's own outside-click closer therefore
// explicitly ignores clicks that land inside an [data-app-select-menu] popup
// -- otherwise picking a month or year (a click outside rootRef) would slam
// the whole panel shut before the navigation could take effect.
//
// Display format is DD/MM/YYYY -- which is also what the stock mockup
// artwork always showed. It was MM/DD/YYYY until Sep 4 2026 (user: "change
// the whole app to dd-mm-yyy, just receipt id stays yyyy-mm-dd"). The note
// that stood here recorded a deliberate divergence from that artwork; the
// divergence is now closed rather than merely re-flagged.
//
// Dates are handled as ISO strings (YYYY-MM-DD) end to end and formatted by
// string parts -- never `new Date('YYYY-MM-DD')` for display, which shifts a
// day west of UTC.

export interface DateTimeRange {
  startDate: string
  endDate: string
  startTime: string
  endTime: string
}

/** Explicit selection identity; manual dates may equal a relative preset. */
export type DateTimeRangeSource = StatsPresetKey | 'custom'

export const EMPTY_DATE_TIME_RANGE: DateTimeRange = { startDate: '', endDate: '', startTime: '', endTime: '' }

export function isDateTimeRangeActive(range: DateTimeRange | null | undefined): boolean {
  return Boolean(range && (range.startDate || range.endDate))
}

interface DateTimeRangePickerProps {
  value: DateTimeRange
  onChange: (range: DateTimeRange, source?: DateTimeRangeSource) => void
  t: (key: string) => string | undefined
  // Time row is optional per surface -- the Sales daily report wants it,
  // a plain list filter may not.
  showTime?: boolean
  /** Hide only the decorative trigger icon on space-constrained surfaces. */
  showCalendarIcon?: boolean
  /** Keep both trigger endpoints fully visible at a smaller toolbar size. */
  compactTriggerLabels?: boolean
  /** Keep the picker's own presets unless its host already renders them. */
  showQuickRanges?: boolean
  /** Reports use continuous endpoints; other callers may use recurring hours. */
  continuous?: boolean
  align?: 'left' | 'right'
  className?: string
  /** Keep the trigger visible but inert (a host that cannot honour the range right now). */
  disabled?: boolean
  // Layout/shape utilities for the trigger button. Omitted => the default
  // compact "Start → End" pill (rounded-md). Surfaces that want the trigger
  // to read as a prominent rectangular field (e.g. the dashboard range box)
  // pass their own e.g. 'flex w-full ... rounded-lg'; border, colors and
  // transition are always layered on top regardless.
  triggerClassName?: string
}

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const DOW_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function isoOf(year: number, month1: number, day: number): string {
  return `${year}-${pad2(month1)}-${pad2(day)}`
}

/** App-wide initial range: the current local business day, in full. */
export function todayDateTimeRange(now?: Date): DateTimeRange {
  return statsPresetRange('today', now)
}

// The hand-typed date parser that used to live here (strict MM/DD/YYYY only)
// moved to utils/dateEntry.ts and grew the keypad forms staff actually use --
// 9032026, 932026, 20260903 -- so the range row reads them exactly like the
// batch and stock-adjust dates. Same 1970-2999 window as before.

// The 24-hour time reader moved to utils/dateEntry.ts as normalizeTimeEntry,
// so this row and the shift date+time fields read "930" the same way. Same
// behaviour: '' clears, null means unreadable so the caller snaps back.

function todayIso(): string {
  return statsPresetRange('today').startDate
}

function lastDayOfMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate()
}

export default function DateTimeRangePicker({
  value,
  onChange,
  t,
  showTime = true,
  showCalendarIcon = false,
  compactTriggerLabels = false,
  showQuickRanges = true,
  continuous = false,
  align = 'left',
  className = '',
  disabled = false,
  triggerClassName,
}: DateTimeRangePickerProps) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const [panelPosition, setPanelPosition] = useState<{
    left: number
    top: number
    width: number
    maxHeight: number
  } | null>(null)
  useDialogKeyboard(panelRef, {
    enabled: open && panelPosition !== null,
    promptOpen: false,
    onEscape: () => {
      setOpen(false)
      rootRef.current?.querySelector('button')?.focus({ preventScroll: true })
    },
    onPromptEscape: () => {},
  })
  const today = todayIso()
  // Calendar view month/year -- follows the range start when one exists.
  const [viewYear, setViewYear] = useState(() => Number((value.startDate || today).slice(0, 4)))
  const [viewMonth, setViewMonth] = useState(() => Number((value.startDate || today).slice(5, 7)))
  // The mid-keystroke text now lives inside DateEntryInput (which owns the
  // mask and the caret); the panel only tracks whether each endpoint's typed
  // text was readable, so the endpoint box can paint its own red border.
  const [startInvalid, setStartInvalid] = useState(false)
  const [endInvalid, setEndInvalid] = useState(false)
  const [rangeInvalid, setRangeInvalid] = useState<boolean | 'dates'>(false)

  useEffect(() => {
    setStartInvalid(false)
    setEndInvalid(false)
    if (value.startDate) {
      setViewYear(Number(value.startDate.slice(0, 4)))
      setViewMonth(Number(value.startDate.slice(5, 7)))
    }
  }, [value.startDate, value.endDate])

  useEffect(() => {
    if (!open) return undefined
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element | null
      // A click inside a portaled AppSelect popup (the month/year menus render
      // to <body>, outside rootRef) must NOT close the panel -- otherwise
      // choosing a month or year slams the whole picker shut before the
      // navigation lands.
      if (target && typeof target.closest === 'function' && target.closest('[data-app-select-menu], [data-portal-menu-content]')) return
      if (rootRef.current?.contains(target as Node) || panelRef.current?.contains(target as Node)) return
      setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  useEffect(() => {
    if (!open) {
      setPanelPosition(null)
      return undefined
    }
    const position = () => {
      const anchor = rootRef.current?.getBoundingClientRect()
      if (!anchor) return
      const viewportWidth = window.innerWidth
      // What is really visible: an iPhone paints its keyboard over the layout viewport.
      const visual = window.visualViewport
      const visibleTop = visual?.offsetTop || 0
      const viewportHeight = visual ? visibleTop + visual.height : window.innerHeight
      const margin = 8
      const gap = 8
      const width = Math.max(0, Math.min(336, viewportWidth - margin * 2))
      const compactViewport = viewportWidth < 640
      const preferredLeft = compactViewport
        ? anchor.left + anchor.width / 2 - width / 2
        : align === 'right' ? anchor.right - width : anchor.left
      const left = Math.min(Math.max(margin, preferredLeft), Math.max(margin, viewportWidth - width - margin))
      const belowTop = anchor.bottom + gap
      const belowHeight = Math.max(0, viewportHeight - belowTop - margin)
      const aboveHeight = Math.max(0, anchor.top - gap - margin - visibleTop)
      const placeBelow = belowHeight >= Math.min(320, aboveHeight) || belowHeight >= aboveHeight
      const maxHeight = Math.max(96, placeBelow ? belowHeight : aboveHeight)
      const wanted = placeBelow ? belowTop : anchor.top - gap - maxHeight
      const top = Math.max(visibleTop + margin, Math.min(wanted, viewportHeight - margin - maxHeight))
      setPanelPosition({ left, top, width, maxHeight })
    }
    position()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    window.visualViewport?.addEventListener('resize', position)
    return () => {
      window.visualViewport?.removeEventListener('resize', position)
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [align, open])

  const apply = (patch: Partial<DateTimeRange>) => {
    // Keep start <= end whenever both ends exist -- swapping beats erroring.
    const next = { ...value, ...patch }
    if (continuous && (next.startTime || next.endTime) && (!next.startDate || !next.endDate)) {
      setRangeInvalid('dates')
      return
    }
    if (next.startDate && next.endDate && next.endDate < next.startDate) {
      const swapped = next.startDate
      next.startDate = next.endDate
      next.endDate = swapped
    }
    if (continuous && next.startDate && next.startDate === next.endDate &&
      (next.endTime || '23:59') < (next.startTime || '00:00')) {
      setRangeInvalid(true)
      return
    }
    setRangeInvalid(false)
    onChange(next, 'custom')
  }

  // Day clicks alternate start -> end -> start... via an explicit phase
  // instead of inferring from an empty endDate. The old inference broke on
  // parents that never hold an empty end (the Dashboard's onChange ignores
  // blank dates), where every click could only ever move the START -- the
  // reported "pick a day then another and it couldn't change". First click
  // sets a one-day range (start=end=that day, so the parent always sees a
  // complete range); the second click extends it (apply() swaps if it lands
  // before the start); the third starts over. State (not a ref) since the
  // second redesign: the active endpoint box shows a blue ring so the
  // alternation is visible, and clicking/focusing a box retargets it.
  const [pickPhase, setPickPhase] = useState<'start' | 'end'>('start')
  const pickDay = (iso: string) => {
    if (pickPhase === 'start') {
      apply({ startDate: iso, endDate: iso })
      setPickPhase('end')
      return
    }
    apply({ endDate: iso })
    setPickPhase('start')
  }

  // DateEntryInput has already normalised whatever was typed (9032026,
  // 9/3/26, 2026-09-03, ...) into ISO 'YYYY-MM-DD', or '' for a cleared
  // field, and reports unreadable text through onInvalidChange -- so this
  // only has to decide what to apply.
  const commitManual = (which: 'start' | 'end', iso: string) => {
    if (which === 'start') {
      if (!iso) { if (value.startDate) apply({ startDate: '' }); return }
      // No-op when unchanged -- a blur re-committing the same date must never
      // fire a second apply that could race a same-tick day click.
      if (iso !== value.startDate) apply({ startDate: iso })
    } else {
      if (!iso) { if (value.endDate) apply({ endDate: '' }); return }
      if (iso !== value.endDate) apply({ endDate: iso })
    }
  }

  const currentYear = Number(today.slice(0, 4))
  // A generous back-window (10y) plus next year, and ALWAYS the year actually
  // in view -- so chevron-navigating past the window still leaves the Year
  // select showing (and freely re-selectable to) the real viewed year rather
  // than silently falling back to the first option.
  const yearOptions = useMemo(() => {
    const years = new Set<number>()
    for (let year = currentYear - 10; year <= currentYear + 1; year += 1) years.add(year)
    years.add(viewYear)
    return Array.from(years).sort((a, b) => a - b).map((year) => ({ value: String(year), label: String(year) }))
  }, [currentYear, viewYear])
  const monthOptions = useMemo(() => MONTH_LABELS.map((fallback, index) => {
    const key = `date_month_${index + 1}`
    const label = t(key)
    return { value: String(index + 1), label: label && label !== key ? label : fallback }
  }), [t])

  const stepViewMonth = (delta: number) => {
    let month = viewMonth + delta
    let year = viewYear
    if (month < 1) { month = 12; year -= 1 }
    if (month > 12) { month = 1; year += 1 }
    setViewMonth(month)
    setViewYear(year)
  }

  const stepViewYear = (delta: number) => setViewYear((year) => year + delta)

  const calendarCells = useMemo(() => {
    const first = new Date(Date.UTC(viewYear, viewMonth - 1, 1))
    // Monday-first offset: JS getUTCDay() is 0=Sun.
    const lead = (first.getUTCDay() + 6) % 7
    const days = lastDayOfMonth(viewYear, viewMonth)
    const cells: Array<{ iso: string; day: number } | null> = []
    for (let i = 0; i < lead; i += 1) cells.push(null)
    for (let day = 1; day <= days; day += 1) cells.push({ iso: isoOf(viewYear, viewMonth, day), day })
    return cells
  }, [viewMonth, viewYear])

  const inRange = (iso: string) => Boolean(value.startDate && value.endDate && iso >= value.startDate && iso <= value.endDate)
  const isEdge = (iso: string) => iso === value.startDate || iso === value.endDate

  const hasSelection = isDateTimeRangeActive(value) || Boolean(value.startTime || value.endTime)
  const activePreset = activeStatsPreset(value)
  const showClear = hasSelection && activePreset === null
  const quickRangeLabel = (key: string, fallback: string) => {
    const label = t(key)
    return label && label !== key ? label : fallback
  }
  const quickRanges = STATS_PRESETS.map((preset) => ({ id: preset.id, label: quickRangeLabel(preset.key, preset.fallback) }))
  const applyQuickRange = (preset: StatsPresetKey) => {
    setRangeInvalid(false)
    const next = statsPresetRange(preset)
    onChange(showTime ? next : { ...next, startTime: '', endTime: '' }, preset)
    const anchor = next.startDate || today
    setViewYear(Number(anchor.slice(0, 4)))
    setViewMonth(Number(anchor.slice(5, 7)))
    setPickPhase('start')
  }

  // Trigger labels: always the literal DD/MM/YYYY format -- as a placeholder
  // when a side is empty, as the real date once picked -- never the words
  // "Start Date"/"End Date" (user, Aug 31). With `showTime` each side also
  // carries its own 24-hour HH:MM (a blank side reads as the day's edge), so
  // the button shows the time scope the page is actually filtering by.
  const triggerEndpoints = rangeTriggerEndpoints(value, showTime)
  // Each endpoint stays on ONE line, date and time together -- never stacked
  // (user, Sep 15: "i want them same compact one row"). When it is tight the
  // answer is a smaller font or less padding, never a wrap or a hidden time.
  //
  // P9 (Sep 16 2026), owner verbatim: "the date start and date end are not
  // responsive in the button row. too small and out of bounds." The floor
  // used to go down to 9px, which is unreadable, AND the clamp scales off
  // the VIEWPORT (`vw`), not this trigger's own box -- when a host row
  // (StatsRangeRow) squeezed the trigger far narrower than the viewport,
  // the text kept its viewport-sized floor and spilled past the box edge.
  // Floor is now 11px everywhere (never below, per the rule), and
  // `overflow-hidden` below is the hard guard: text can never paint outside
  // the row even if a future host still under-sizes the box. With `showTime`
  // the root below also asks for its own max-content width (`min-w-max`), so
  // a wrapping host moves its neighbouring buttons down before it would ever
  // squeeze a time out of the box -- measured from the real text, in any font.
  const triggerEndpoint = ({ date, time }: TriggerEndpoint) => (
    <span className={`inline-flex min-w-0 items-baseline justify-center ${time ? 'gap-0.5 tracking-tight' : 'gap-1'} whitespace-nowrap tabular-nums leading-none overflow-hidden ${compactTriggerLabels ? 'text-[clamp(11px,3.35vw,12px)]' : 'text-[clamp(11px,3.35vw,14px)]'}`}>
      <span>{date}</span>
      {time ? <span className="font-medium opacity-80">{time}</span> : null}
    </span>
  )

  // One endpoint box: START or END label, the date itself as a LARGE editable
  // DD/MM/YYYY input (bumped from text-xs per user direction "the dates can
  // be made larger"), and that endpoint's month + year selects underneath.
  // The box for the endpoint the next calendar click will set carries a blue
  // ring; mousedown anywhere in a box retargets the click sequence to it.
  const renderEndpointBox = (which: 'start' | 'end') => {
    const iso = which === 'start' ? value.startDate : value.endDate
    const invalid = which === 'start' ? startInvalid : endInvalid
    const label = which === 'start' ? (t('range_start') || 'Start') : (t('range_end') || 'End')
    const active = pickPhase === which
    return (
      <div
        className={`min-w-0 rounded-lg border p-1.5 transition ${invalid
          ? 'border-red-300 dark:border-red-700'
          : active
            ? 'border-blue-400 ring-1 ring-blue-300/70 dark:border-blue-500 dark:ring-blue-600/50'
            : 'border-slate-200 dark:border-slate-600'}`}
        onMouseDown={() => setPickPhase(which)}
      >
        {/* Kept compact on purpose -- the user's "make the dates larger"
            was about the OUTSIDE trigger pill, not this panel.
            The typed field is the shared DateEntryInput (Sep 3): a bare
            digit run like 9032026 normalises to 09/03/2026 on Enter/blur,
            exactly as on every batch and stock-adjust date. The box paints
            its own red border from onInvalidChange, so the field's own
            error affordance is suppressed (showError={false}) rather than
            doubling it, and Enter stays inside the panel
            (advanceOnCommit={false}) instead of jumping to the calendar. */}
        {/* A range looks back: a date typed without its year is the last one. One typed with a later date is kept
            (the end of this month), so no last day here. */}
        <DateEntryInput
          when="past"
          max="2999-12-31"
          value={iso}
          onChange={(next) => commitManual(which, next)}
          onInvalidChange={(next) => (which === 'start' ? setStartInvalid(next) : setEndInvalid(next))}
          showError={false}
          advanceOnCommit={false}
          bare
          label={label}
          t={t}
          className={`w-full bg-transparent text-center font-semibold outline-none placeholder:font-normal placeholder:text-slate-400 ${invalid ? 'text-red-600 dark:text-red-400' : 'text-slate-900 dark:text-slate-50'}`}
          placeholder="dd/mm/yyyy"
          ariaLabel={which === 'start' ? (t('range_start') || 'Start date') : (t('range_end') || 'End date')}
        />
        {/* The month/year selects that used to sit here moved into the
            calendar's own header row (user, Aug 30: "the month and year
            can move from start to end date to the 'month year row'
            calendar"). The box stays: label + editable date + the
            which-endpoint-does-the-next-click-set targeting ring. */}
      </div>
    )
  }

  return (
    <div ref={rootRef} className={`relative max-w-full ${showTime ? 'min-w-max' : 'min-w-0'} ${className}`}>
      {/* Trigger pill: text-sm font-semibold base (was text-xs font-medium)
          -- the user asked for LARGER dates on the OUTSIDE pill specifically
          (Aug 30), while the panel inside stays compact.
          min-h-10 (2.5rem) is applied on EVERY variant, ahead of any caller
          triggerClassName, so the Start -> End field is exactly as tall as the
          shared search bar (`.input`, min-height 2.5rem) and the app's other
          standard controls (buttons are also min-height 2.5rem) -- user, Aug 31:
          "on smaller screens ... start and end date fields share the same height
          as the search bar". It is a height FLOOR only, so it never shrinks a
          taller caller and never changes width or layout. Callers must therefore
          NOT set their own min-h on the trigger (it would fight this one). */}
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((current) => {
          // A fresh open always starts a fresh day-click sequence.
          if (!current) setPickPhase('start')
          return !current
        })}
        className={`min-h-10 min-w-0 max-w-full overflow-hidden disabled:opacity-50 ${triggerClassName || 'inline-flex items-center gap-2 rounded-md px-3 py-1.5 sm:gap-2.5 sm:px-4 sm:py-2.5 sm:min-w-[15rem]'} border text-sm font-semibold transition ${hasSelection
          ? 'border-blue-400 bg-blue-50 text-blue-800 shadow-sm dark:border-blue-600 dark:bg-blue-900/30 dark:text-blue-100'
          : 'border-slate-300 bg-white text-slate-700 hover:border-blue-300 hover:bg-blue-50/50 hover:text-blue-700 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-blue-600'}`}
        aria-expanded={open}
        aria-label={t('date_time_range') || 'Date and time range'}
      >
        {showCalendarIcon && <CalendarDays className="h-4 w-4 shrink-0 text-blue-500 dark:text-blue-400" />}
        {/* With a time on the button the track is `[display:grid]`, not `grid`:
            below 768px main.css forces `.grid { gap: .75rem !important }`,
            which would add 16px of air around the arrow and push the time out
            of a tight row. The date-only track keeps its existing look. */}
        <span className={`${showTime ? '[display:grid] gap-0.5' : 'grid gap-1'} min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center overflow-hidden ${hasSelection ? '' : 'text-slate-400 dark:text-slate-500'}`} data-date-range-trigger-values>
          {triggerEndpoint(triggerEndpoints.start)}
          <ArrowRight className={`${showTime ? 'h-3 w-3' : 'h-4 w-4'} shrink-0 text-blue-500 dark:text-blue-400`} strokeWidth={2.5} aria-hidden="true" />
          {triggerEndpoint(triggerEndpoints.end)}
        </span>
      </button>

      {open && panelPosition && typeof document !== 'undefined' ? createPortal(
        <div
          ref={panelRef}
          data-date-time-range-panel
          role="dialog"
          aria-label={t('date_time_range') || 'Date and time range'}
          style={panelPosition}
          className="fixed z-[1080] overflow-y-auto overscroll-contain rounded-lg border border-slate-200 bg-white p-2.5 shadow-xl dark:border-slate-700 dark:bg-slate-900"
        >
          {/* Header: Clear (only for a hand-typed range -- a preset, incl. All time, is its own way back) + the red close ✕. */}
          <div className="mb-2 flex items-center gap-2">
            <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">{t('date_time_range') || 'Date range'}</span>
            {showClear ? (
              <button
                type="button"
                className="ml-auto text-xs font-medium text-slate-500 underline-offset-2 hover:text-slate-700 hover:underline dark:text-slate-400 dark:hover:text-slate-200"
                onClick={() => onChange({ ...EMPTY_DATE_TIME_RANGE }, 'all')}
              >
                {t('clear') || 'Clear'}
              </button>
            ) : null}
            <button
              type="button"
              className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-red-600 text-white hover:bg-red-700 ${showClear ? '' : 'ml-auto'}`}
              onClick={() => setOpen(false)}
              aria-label={t('close') || 'Close'}
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Quick ranges lead the panel so the most common choices are
              available before the manual Start / End fields. */}
          {showQuickRanges ? <div className="mb-2 border-b border-slate-100 pb-2 dark:border-slate-700/60" data-date-time-range-presets>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">{quickRangeLabel('quick_range', 'Quick range')}</div>
            <ChipRail label={quickRangeLabel('quick_range', 'Quick range')}>
              {quickRanges.map((preset) => (
                <RailChip key={preset.id} selected={activePreset === preset.id} onClick={() => applyQuickRange(preset.id)}>
                  {preset.label}
                </RailChip>
              ))}
            </ChipRail>
          </div> : null}

          {/* Start | → | End endpoint boxes (see renderEndpointBox above). */}
          <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1.5">
            {renderEndpointBox('start')}
            <ArrowRight className="h-5 w-5 shrink-0 text-blue-500 dark:text-blue-400" strokeWidth={2.5} aria-hidden="true" />
            {renderEndpointBox('end')}
          </div>

          {showTime ? (
            <div className="mt-2 grid min-w-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1.5" data-date-range-time-inputs>
              <TimeEntryInput value={value.startTime} onChange={(next) => apply({ startTime: next })}
                t={t} label={t('start_time') || 'Start time'} ariaLabel={t('start_time') || 'Start time'}
                placeholder="HH:MM" advanceOnCommit={false} className="text-center tabular-nums" />
              <span className="text-[10px] font-semibold text-slate-400">24h</span>
              <TimeEntryInput allowEndOfDay value={value.endTime} onChange={(next) => apply({ endTime: next })}
                t={t} label={t('end_time') || 'End time'} ariaLabel={t('end_time') || 'End time'}
                placeholder="HH:MM" advanceOnCommit={false} className="text-center tabular-nums" />
            </div>
          ) : null}

          {rangeInvalid ? <p role="alert" className="ui-error mt-2">
            {rangeInvalid === 'dates' ? t('please_select_start_end_dates') : <>{t('end_date') || 'End date'} / {t('end_time') || 'End time'} ≥ {t('start_date') || 'Start date'} / {t('start_time') || 'Start time'}</>}
          </p> : null}

          {/* Calendar range grid, Monday-first, with its own ‹ month › nav. */}
          <div className="mt-3 rounded-lg border border-slate-100 p-2 dark:border-slate-700/60">
            <div className="mb-1 grid grid-cols-[auto_auto_minmax(0,1fr)_auto_auto] items-center gap-0.5">
              <button
                type="button"
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => stepViewYear(-1)}
                aria-label={`${quickRangeLabel('previous', 'Previous')} ${quickRangeLabel('year', 'year')}`}
                data-date-range-nav="previous-year"
              >
                <ChevronsLeft className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => stepViewMonth(-1)}
                aria-label={`${quickRangeLabel('previous', 'Previous')} ${quickRangeLabel('month', 'month')}`}
                data-date-range-nav="previous-month"
              >
                <ChevronLeft className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
              </button>
              {/* Month + Year are SELECTS right here in the calendar header
                  (user, Aug 30) — changing either retargets the visible
                  month; day clicks keep setting whichever endpoint box is
                  ringed. Chevron-less/compact per the earlier direction. */}
              <span className="flex min-w-0 items-center justify-center gap-1">
                <AppSelect
                  value={String(viewMonth)}
                  options={monthOptions}
                  onChange={(next) => setViewMonth(Number(next))}
                  ariaLabel={t('month') || 'Month'}
                  buttonClassName="justify-center !px-1.5 !py-0.5 text-center !text-xs font-semibold"
                />
                <AppSelect
                  value={String(viewYear)}
                  options={yearOptions}
                  onChange={(next) => setViewYear(Number(next))}
                  ariaLabel={t('year') || 'Year'}
                  buttonClassName="justify-center !px-1.5 !py-0.5 text-center !text-xs font-semibold"
                />
              </span>
              <button
                type="button"
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => stepViewMonth(1)}
                aria-label={`${quickRangeLabel('next', 'Next')} ${quickRangeLabel('month', 'month')}`}
                data-date-range-nav="next-month"
              >
                <ChevronRight className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => stepViewYear(1)}
                aria-label={`${quickRangeLabel('next', 'Next')} ${quickRangeLabel('year', 'year')}`}
                data-date-range-nav="next-year"
              >
                <ChevronsRight className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
              </button>
            </div>
            <div className="grid grid-cols-7 text-center text-[10px] font-semibold text-slate-600 dark:text-slate-300">
              {DOW_LABELS.map((label, index) => <div key={label} data-date-range-weekday className="min-w-0 break-words py-0.5">{quickRangeLabel(`date_weekday_${index + 1}`, label)}</div>)}
            </div>
            <div className="grid grid-cols-7 text-center text-xs">
              {calendarCells.map((cell, index) => cell ? (
                <button
                  key={cell.iso}
                  type="button"
                  // preventDefault on mousedown: a day click must never first
                  // blur the manual input (its blur re-commit raced this very
                  // click and swallowed the selection -- the reported
                  // "pick a day, pick another, nothing changes" bug).
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pickDay(cell.iso)}
                  className={`mx-auto my-px flex h-7 w-7 [--hit-y:-1px] items-center justify-center rounded-md transition ${isEdge(cell.iso)
                    ? 'bg-slate-800 font-semibold text-white dark:bg-slate-200 dark:text-slate-900'
                    : inRange(cell.iso)
                      ? 'bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-100'
                      : cell.iso === today
                        ? 'text-slate-900 ring-1 ring-slate-400 dark:text-white dark:ring-slate-500'
                        : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'}`}
                  aria-label={cell.iso}
                >
                  {cell.day}
                </button>
              ) : <div key={`lead-${index}`} />)}
            </div>
          </div>

        </div>,
        document.body,
      ) : null}
    </div>
  )
}
