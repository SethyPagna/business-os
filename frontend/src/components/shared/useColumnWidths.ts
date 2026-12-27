import { useCallback, useState } from 'react'
import { parseStoredWidths, widthsStorageKey, type ColumnWidths } from './columnWidths.ts'

const read = (key: string): ColumnWidths => {
  try { return parseStoredWidths(localStorage.getItem(key)) } catch { return {} }
}

export function useColumnWidths(table: string, userId: unknown) {
  const storageKey = widthsStorageKey(table, userId)
  const [widths, setWidths] = useState<ColumnWidths>(() => read(storageKey))

  const change = useCallback((column: string, rem: number | null) => {
    setWidths((previous) => {
      const next = { ...previous }
      if (rem === null) delete next[column]
      else next[column] = rem
      try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch { /* storage blocked or full: the width holds until reload */ }
      return next
    })
  }, [storageKey])

  return { widths, change }
}
