// Where a report draws its column menu and its export button when the surface around it holds a place for them:
// the report window's header, the foot of the wide controls side, a preview's header. `columns` undefined means
// "draw it where you are"; null means the place is not on screen yet.
import { createContext } from 'react'

export interface ReportSlots {
  columns?: HTMLElement | null
  exportSlot?: HTMLElement | null
  /** Inside the report window, whose own header already names the report. */
  windowed?: boolean
  /** Closes the preview a link stands in, before the page changes. */
  leave?: () => void
}

export const ReportSlotsContext = createContext<ReportSlots>({})
