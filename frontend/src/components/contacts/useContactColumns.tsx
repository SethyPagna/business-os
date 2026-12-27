import { useRef } from 'react'
import { useApp as useAppHook } from '../../AppContext.tsx'
import ColumnResizeHandle from '../shared/ColumnResizeHandle.tsx'
import { useColumnWidths } from '../shared/useColumnWidths.ts'

const useApp = useAppHook as unknown as () => { user?: { id?: string | number | null } | null; t?: (key: string) => string | undefined }

/**
 * Draggable columns for the Contacts tables. Nothing changes before the first drag; that drag first notes every width as it stands, so
 * no other column jumps, and from then on the widths are the person's own. The last column has no grip and keeps the spare width.
 */
export function useContactColumns(table: string) {
  const { user, t } = useApp()
  const { widths, change } = useColumnWidths(table, user?.id)
  const rowRef = useRef<HTMLTableRowElement | null>(null)
  const fixed = Object.keys(widths).length > 0

  const resize = (column: string, rem: number) => {
    if (!fixed) {
      const heads = Array.from(rowRef.current?.querySelectorAll<HTMLElement>('th[data-column]') ?? [])
      for (const head of heads.slice(0, -1)) change(String(head.getAttribute('data-column')), head.getBoundingClientRect().width / 16)
    }
    change(column, rem)
  }

  return {
    rowRef,
    /** Classes the table takes once a column was dragged: the widths hold, and long text wraps instead of running over. */
    // A column switched on after the drag has no noted width and would be squeezed; it takes a default one. The last column has no
    // grip, so it keeps the spare width.
    tableClass: fixed ? 'table-fixed [&_td]:!whitespace-normal [&_td]:[overflow-wrap:anywhere] [&_th:has([data-column-resize]):not([style])]:w-32' : '',
    style: (column: string) => (widths[column] ? { width: `${widths[column]}rem` } : undefined),
    grip: (column: string, label: string) => (
      <ColumnResizeHandle label={`${t?.('column_width') || 'Column width'}: ${label}`} edge="right" onResize={(rem) => resize(column, rem)} onReset={() => change(column, null)} />
    ),
  }
}
