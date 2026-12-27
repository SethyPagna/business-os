import { useEffect, useState } from 'react'
import { followToday } from '../pos/businessDayWatch.ts'
import { todayDateTimeRange, type DateTimeRange } from './DateTimeRangePicker.tsx'

/** A date range that opens on today and keeps meaning today while the page stays open. */
export function useTodayRange() {
  const [range, setRange] = useState<DateTimeRange>(() => todayDateTimeRange())
  useEffect(() => followToday<DateTimeRange>(setRange, todayDateTimeRange, {
    now: Date.now,
    win: window,
    doc: document,
    setTimer: (callback, ms) => window.setTimeout(callback, ms),
    clearTimer: (handle) => window.clearTimeout(handle as number),
  }), [])
  return [range, setRange] as const
}
