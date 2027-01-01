import X from 'lucide-react/dist/esm/icons/x.js'
import { useId, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useApp as useAppHook } from '../../app/AppContextCore.tsx'
import { useCloseGuard } from '../../utils/useCloseGuard.ts'
import { useVisualViewportInset } from '../../utils/useVisualViewportInset.ts'
import type { DraftPreservingMinimize, UnsavedChangesDeclaration } from '../../utils/closeGuard.ts'
import { ModalCloseContext } from './modalCloseContext.ts'
import UnsavedChangesPrompt from './UnsavedChangesPrompt.tsx'
import { useDialogKeyboard } from './useDialogKeyboard.ts'
import BesideDivider from './BesideDivider.tsx'
import { useBesideWindow } from './besideWindow.ts'
import { useRoomBeside } from '../../utils/useViewport.ts'

// Same cast UnsavedChangesPrompt.tsx uses next to this file -- Modal is
// rendered from every admin surface, all of which sit under the one
// AppProvider, so useApp() is always safe here.
const useApp = useAppHook as unknown as () => { t: (key: string) => string }

type ModalSize = 'sm' | 'md' | 'lg' | 'xl'

type ModalProps = {
  title: ReactNode
  onClose: () => void
  children: ReactNode
  // F3 (Part 424): optional controls rendered between the title and the ✕
  // (e.g. a flow's − minimize button). Interactive children are already
  // drag-exempt via handlePointerDown's closest('button...') guard.
  headerExtra?: ReactNode
  // Capability, not decoration: supply only when this callback synchronously
  // preserves the current draft and parks a restorable flow. Its presence is
  // what allows the unsaved prompt to show a minimize control; dirty/workKey
  // declarations alone never imply that navigation can preserve a draft.
  onMinimize?: DraftPreservingMinimize
  /**
   * Omit the header Close control only when the surrounding workflow is
   * intentionally mandatory and offers no dismissal at all. Ordinary modals
   * keep the accessible Close button by default; use closeDisabled when a
   * temporary in-flight operation, rather than the workflow itself, blocks it.
   */
  closeAffordance?: 'visible' | 'omitted'
  /** Blocks every dismissal affordance while a child operation must finish. */
  closeDisabled?: boolean
  /** Opt in to the dialog keyboard contract (useDialogKeyboard): focus in/out, Tab trap, Escape through the guard. */
  keyboard?: boolean
  /**
   * A yes/no or which-way question: no X beside its own Cancel or Back, and
   * Escape or a tap outside answer as `onClose`, ahead of the window under it.
   */
  question?: boolean
  /** The details of a list's row: from 1024 px they stand beside the list and the page stays usable (styles/main.css, .window-beside).
   *  'held': something is typed or running in it, so the page waits. */
  beside?: boolean | 'held'
  wide?: boolean
  size?: ModalSize
  // Lets the operator drag the modal window around by its header -- added
  // for the large import modals (Contacts/Inventory/Products/Sales), which
  // can otherwise sit over the exact rows/state someone needs to glance at
  // while reviewing an import. Four call sites already passed this prop
  // before this component ever implemented it (a real typecheck break,
  // not just an unused prop) -- see CHANGES-VERIFIED.md.
  draggable?: boolean
  // Nested tools such as the barcode camera are opened from inside another
  // modal. Give them an explicit higher layer so their controls and scan
  // result cannot fall behind or interact with the parent workflow.
  layer?: 'default' | 'nested' | 'top'
  /**
   * The content draws its own header and close control, as the camera sheet does with its close button over the
   * video. No header row and no body padding render, so the content runs edge to edge; `title` stays as the dialog's
   * screen-reader name. The content must offer a way out: Modal no longer does.
   */
  bare?: boolean
  // S4-21: REQUIRED, and required on purpose. Every modal must say whether
  // closing it can lose work; a new modal that says nothing does not
  // compile, which is the only version of "every modal and float in the
  // app, not a one-off" that survives the next twenty modals.
  //   'read-only'   nothing here can be edited and lost
  //   { workKey }   the utils/dirtyWork.ts key this modal registered
  //   { dirty }     a direct answer, for work that cannot outlive the modal
  // Scoped to THIS modal: a nested tool (the barcode camera opened from
  // inside a product form) declares its own 'read-only' and closes
  // straight through -- the parent form's key is never consulted by the
  // child's ✕.
  unsavedChanges: UnsavedChangesDeclaration
}

export default function Modal({ title, onClose, children, wide, size, draggable, headerExtra, onMinimize, closeAffordance = 'visible', closeDisabled = false, keyboard = false, question = false, beside = false, layer = 'default', bare = false, unsavedChanges }: ModalProps) {
  const titleId = useId()
  const { t } = useApp()
  const tr = (key: string, fallback: string): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }
  // Every admin dialog in the app renders through this component, so this is
  // the one place that has to keep `--kb-inset` current: .modal-viewport-safe
  // and .modal-panel-safe (styles/main.css) subtract it so a sticky Save/
  // Cancel footer stays above the iOS on-screen keyboard, which does not
  // shrink the layout viewport and therefore is invisible to `dvh`.
  useVisualViewportInset()
  const closeGuard = useCloseGuard(unsavedChanges, onClose, onMinimize)
  const requestClose = closeDisabled ? () => {} : closeGuard.requestClose
  const widthClass =
    size === 'sm' ? 'max-w-lg' :
    size === 'lg' ? 'max-w-3xl' :
    size === 'xl' ? 'max-w-4xl' :
    wide          ? 'max-w-4xl' :
    'max-w-2xl'

  const [offset, setOffset] = useState({ x: 0, y: 0 })
  // Typed work holds the page: a press on it asks first, as it does over a window in the middle.
  const besideHeld = beside === 'held' || closeDisabled || !(unsavedChanges === 'read-only' || ('dirty' in unsavedChanges && !unsavedChanges.dirty))
  const besideClass = !beside ? '' : besideHeld ? ' window-beside window-beside-held' : ' window-beside'
  const pageFree = useBesideWindow(Boolean(beside), besideHeld, onClose)
  const roomBeside = useRoomBeside()
  const pressOutsideCloses = question || (beside === true && besideHeld && roomBeside)
  // A window that opens beside a free page leaves the focus, and so Tab, with the list.
  const [takesFocus] = useState(!pageFree)
  // The X stands above the window's corner (owner, 27 Dec).
  const closeAbove = closeAffordance === 'visible' && !question && !bare
  const pressedOutsideRef = useRef(false)
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  useDialogKeyboard(panelRef, { enabled: keyboard || question, question, trap: keyboard && takesFocus, promptOpen: closeGuard.promptOpen, onEscape: requestClose, onPromptEscape: closeGuard.dismissPrompt })
  // Keep the whole panel inside the visible viewport whenever it fits. The
  // former 48px "still grabbable" rule allowed almost the entire analytics
  // dialog to be dragged beyond an iPhone edge.
  const DRAG_EDGE_MARGIN = 8
  // A dragged window stops this far under the top edge, so its X stays on the screen.
  const DRAG_TOP_MARGIN = closeAbove ? 56 : DRAG_EDGE_MARGIN

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!draggable) return
    // If the press started on the close button (or any other interactive
    // child that might land in the header later), don't start a drag or
    // capture the pointer -- capturing here retargets the subsequent click
    // to this wrapper instead of the button, so the button's own onClick
    // (e.g. onClose) never fires. Only the bare header background should
    // initiate a drag.
    const target = e.target as HTMLElement | null
    if (target?.closest('button, a, input, select, textarea, [role="button"]')) return
    dragRef.current = { startX: e.clientX, startY: e.clientY, originX: offset.x, originY: offset.y }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!draggable || !dragRef.current) return
    const { startX, startY, originX, originY } = dragRef.current
    let nextX = originX + (e.clientX - startX)
    let nextY = originY + (e.clientY - startY)
    const rect = panelRef.current?.getBoundingClientRect()
    if (rect && typeof window !== 'undefined') {
      // rect already includes the currently-applied offset, so recover the
      // untransformed ("home") position to clamp against, then re-derive it.
      const homeLeft = rect.left - offset.x
      const homeTop = rect.top - offset.y
      const viewport = window.visualViewport
      const viewportWidth = viewport?.width || window.innerWidth
      const viewportHeight = viewport?.height || window.innerHeight
      const minX = DRAG_EDGE_MARGIN - homeLeft
      const maxX = viewportWidth - DRAG_EDGE_MARGIN - homeLeft - rect.width
      const minY = DRAG_TOP_MARGIN - homeTop
      const maxY = viewportHeight - DRAG_EDGE_MARGIN - homeTop - rect.height
      nextX = rect.width <= viewportWidth - (DRAG_EDGE_MARGIN * 2)
        ? Math.min(Math.max(nextX, minX), maxX)
        : 0
      nextY = rect.height <= viewportHeight - DRAG_TOP_MARGIN - DRAG_EDGE_MARGIN
        ? Math.min(Math.max(nextY, minY), maxY)
        : 0
    }
    setOffset({ x: nextX, y: nextY })
  }
  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!draggable) return
    dragRef.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
  }

  const node = (
    // overflow-y-auto + items-start (with items-center restored once there's
    // room) added Aug 19 2026: the old items-center-only wrapper had no
    // scroll of its own, so when a modal's content (e.g. the barcode
    // scanner's tall video area) pushed the panel taller than the viewport,
    // centering clipped the excess off BOTH top and bottom equally -- and
    // since this wrapper couldn't scroll, whatever got pushed above y=0
    // (the header, including the close button) was genuinely unreachable,
    // not just visually cut off. Now the wrapper can scroll to reveal
    // anything past the top on short/landscape viewports, and py-8 gives
    // room to actually scroll to instead of the panel sitting flush against
    // the viewport edge with nothing to grab.
    // pointer-events-auto is explicit, not decorative: `pointer-events` is
    // an inherited CSS property, and this Modal used to sometimes get
    // mounted as a descendant of an ancestor that sets `pointer-events-none`
    // on itself (e.g. BackgroundImportTracker.tsx's floating-widget
    // positioning wrapper). Kept even now that the whole node is portalled
    // to document.body (see below) -- cheap, and guards against a future
    // ancestor doing the same thing again.
    // z-[1050] (was z-50): now that this whole node is portalled directly
    // to document.body (see below), its z-index competes in the SAME
    // global stacking context as the app's other body-level fixed overlays
    // instead of being scoped inside whatever ancestor happened to mount
    // it. z-50 was never wrong for a nested Modal (any local ancestor's
    // own stacking context made it "win" against ordinary page content
    // regardless), but at the top level it would have lost to
    // BackgroundImportTracker.tsx's chip/panel (z-[1000]) and
    // NotificationCenter.tsx's dropdown (z-[1010]) -- i.e. exactly the
    // widgets a Modal like the Import Report is opened from. Placed above
    // both, but deliberately still below App.tsx's toast layer (z-[1100])
    // -- a toast confirming an action taken while a modal is open should
    // stay visible on top of it, not get hidden behind the backdrop.
    <div
      className={`modal-viewport-safe ${closeAbove ? 'window-close-room' : ''} pointer-events-auto fixed inset-0 bg-black/50 flex items-start sm:items-center justify-center ${layer === 'top' ? 'z-[1090]' : layer === 'nested' ? 'z-[1070]' : 'z-[1050]'} overflow-y-auto sm:p-4${besideClass}`}
      role="dialog"
      aria-modal={pageFree ? undefined : 'true'}
      aria-labelledby={titleId}
      onPointerDown={pressOutsideCloses ? (event) => { pressedOutsideRef.current = event.target === event.currentTarget } : undefined}
      onClick={pressOutsideCloses ? (event) => {
        if (event.target !== event.currentTarget) return
        event.stopPropagation()
        if (pressedOutsideRef.current) requestClose()
      } : undefined}
    >
      <div
        ref={panelRef}
        className={`modal-panel-safe ${closeAbove ? 'window-close-above' : ''} bg-white dark:bg-gray-800 rounded-2xl shadow-2xl w-full ${widthClass} flex flex-col fade-in my-auto${bare ? ' overflow-hidden' : ''}`}
        style={draggable && (offset.x || offset.y) ? { transform: `translate(${offset.x}px, ${offset.y}px)` } : undefined}
      >
        {bare ? <h2 id={titleId} className="sr-only">{title}</h2> : null}
        {bare ? null : (
        <div
          className={`flex min-w-0 items-center justify-between gap-2 border-b border-gray-200 p-3 dark:border-gray-700 sm:p-4 flex-shrink-0 ${draggable ? 'cursor-move select-none touch-none' : ''}`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
        >
          <h2 id={titleId} className="detail-scroll-text min-w-0 flex-1 text-base font-bold text-gray-900 dark:text-white sm:text-lg" title={typeof title === 'string' ? title : undefined}>{title}</h2>
          <div className="flex shrink-0 items-center gap-2">
          {headerExtra}
          {closeAbove ? (
            <button
              type="button"
              onClick={requestClose}
              disabled={closeDisabled}
              aria-label={tr('close', 'Close')}
              title={tr('close', 'Close')}
              className="window-close"
            ><X className="h-5 w-5" aria-hidden="true" /></button>
          ) : null}
          </div>
        </div>
        )}
        {/* The guarded close is published to the content so a Cancel button
            inside the modal goes through the SAME check as the ✕ -- see
            modalCloseContext.ts. */}
        <ModalCloseContext.Provider value={requestClose}>
          <div className={bare ? 'modal-scroll' : 'modal-scroll p-3 sm:p-4'}>{children}</div>
        </ModalCloseContext.Provider>
      </div>
      {beside ? <BesideDivider /> : null}
      <UnsavedChangesPrompt guard={closeGuard} />
    </div>
  )

  // Portalled straight to document.body -- this is the real fix for the
  // "import report opens broken/frozen, can't be closed" report. Before
  // this change, a Modal rendered from inside BackgroundImportTracker.tsx's
  // floating-widget tree (e.g. the Import Report opened from the imports
  // notification/tracker chip) stayed nested under App.tsx's `<main>`,
  // which has `overflow-hidden` (App.tsx's flex layout for the sidebar+
  // content row). `position: fixed` escapes normal layout, but a browser
  // still CLIPS a fixed-position descendant's paint to an `overflow-hidden`
  // ancestor's box, even though that ancestor isn't fixed's containing
  // block -- a well-known CSS gotcha, not a positioning bug in this
  // component's own classes. The effect matched exactly what was reported:
  // `<main>` itself has no scrollbar of its own (`overflow-hidden`, not
  // `auto`), so once this dialog's dimmed backdrop + panel were clipped
  // to that box, there was no way to scroll the page to reach whatever
  // part of the dialog (often the header and its Close button) fell
  // outside the visible, clipped rectangle -- the dialog looked "frozen"
  // because the one thing that could have gotten you back to its header
  // (page scroll) did nothing, `<main>` had none to give. Rendering into
  // document.body sidesteps every such ancestor (this one and any future
  // one) the same way this codebase's other portalled overlays already do
  // (NotificationCenter.tsx's own dropdown, PortalMenu.tsx, AppSelect.tsx).
  if (typeof document === 'undefined') return node
  return createPortal(node, document.body)
}
