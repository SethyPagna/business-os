import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react'
import { followToday } from '../pos/businessDayWatch.ts'
import { todayDateTimeRange, type DateTimeRange } from './DateTimeRangePicker.tsx'

/** A date range that opens on today and keeps meaning today while the page stays open. */
export function useTodayRange() {
  const [range, setRange] = useState<DateTimeRange>(() => todayDateTimeRange())
  // A range somebody chose is theirs, even when its dates are today's.
  const chosen = useRef(false)
  const choose = useCallback((next: SetStateAction<DateTimeRange>) => { chosen.current = true; setRange(next) }, [])
  useEffect(() => followToday<DateTimeRange>(setRange, todayDateTimeRange, {
    now: Date.now,
    win: window,
    doc: document,
    setTimer: (callback, ms) => window.setTimeout(callback, ms),
    clearTimer: (handle) => window.clearTimeout(handle as number),
  }, () => chosen.current), [])
  return [range, choose] as const
}
