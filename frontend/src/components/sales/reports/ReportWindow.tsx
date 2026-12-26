// Below the two-sided width a report opens in this window over the Overview; closing returns to it.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Fold from '../../shared/kit/Fold.tsx'
import { reportWindowShouldClose } from './reportWindowClose.ts'
import { ReportSlotsContext } from './reportSlots.ts'

const PANEL = '.reports-report-window'

function layerOpenAbove(): boolean {
  const panel = document.querySelector(PANEL)
  return Array.from(document.querySelectorAll('[role="dialog"], [role="menu"], [role="listbox"]'))
    .some((layer) => !!panel && !panel.contains(layer) && !layer.contains(panel))
}

export default function ReportWindow({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const layerAbove = useRef(false)
  // A Back that stepped down from a layer above left the window's history entry behind; closing takes it away.
  const keptEntry = useRef(false)
  useEffect(() => {
    // Read before anything handles the key: a menu closes itself first.
    const note = (event: KeyboardEvent) => { if (event.key === 'Escape') layerAbove.current = layerOpenAbove() }
    window.addEventListener('keydown', note, true)
    return () => window.removeEventListener('keydown', note, true)
  }, [])

  const close = () => {
    // The Fold passes no event to onClose, and only the event says what asked.
    const event = window.event
    const allowed = reportWindowShouldClose(event, {
      appRoot: document.getElementById('root'),
      panel: document.querySelector(PANEL),
      layerAbove: layerAbove.current,
      historyState: window.history.state,
    })
    if (!allowed) {
      if (event?.type === 'popstate') keptEntry.current = true
      return
    }
    if (keptEntry.current && event?.type !== 'popstate' && (window.history.state as { __businessOsFold?: boolean } | null)?.__businessOsFold) window.history.back()
    onClose()
  }

  // The report draws its export button and its column menu here, left of the close button.
  const [exportSlot, setExportSlot] = useState<HTMLElement | null>(null)
  const [columns, setColumns] = useState<HTMLElement | null>(null)
  const slots = useMemo(() => ({ columns, exportSlot, windowed: true }), [columns, exportSlot])

  return (
    <Fold
      open
      onClose={close}
      title={title}
      size="lg"
      className="reports-fold-panel reports-report-window"
      actions={<><span ref={setExportSlot} className="reports-window-export" /><span ref={setColumns} className="reports-columns-slot" /></>}
    >
      <ReportSlotsContext.Provider value={slots}>
        <div className="reports-window-body" data-reports-fold="">{children}</div>
      </ReportSlotsContext.Provider>
    </Fold>
  )
}
