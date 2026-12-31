import AlertTriangle from 'lucide-react/dist/esm/icons/alert-triangle.js'
import { createContext, useContext, type ReactNode } from 'react'
import Modal from './Modal'
import Sentences from './Sentences.tsx'

// Shared compact "review before you commit" confirmation dialog (Part 563).
// The single, on-brand answer to the user's "confirm / double-check" ask: one
// small modal that SUMMARIZES what is about to happen (a short list of
// label/value review rows) and gates the action behind an explicit
// Confirm/Cancel. It replaces the app's scattered, inconsistent confirmation
// surfaces -- ~23 native window.confirm() popups (off-brand, untranslatable) --
// with a consistent, translated dialog that matches DeleteConfirmModal (which
// stays the reference for destructive flows) and the shared Modal chrome.
//
// Deliberately presentational and prop-driven so every mutating action across
// the app can reuse it: callers pass a title, an optional lead `message` (e.g.
// the record's name), the `items` review rows, and Confirm/Cancel handlers.
// `danger` gives destructive actions the red banner + red button treatment.
// The promise-based "await a choice mid-save" wiring lives at each call site
// (mirroring ProductForm's existing askRenameChoice/askCreateVerdict pattern),
// not here -- this component only renders and reports the click.

type Translate = (key: string, fallback?: string) => string | undefined
export type ConfirmDialogLayer = 'default' | 'nested' | 'top'
export const ConfirmDialogLayerContext = createContext<ConfirmDialogLayer>('default')

export type ConfirmReviewItem = {
  label: ReactNode
  value: ReactNode
}

type ConfirmDialogProps = {
  title: ReactNode
  /** One-line lead describing the action (often the record's name, bolded). */
  message?: ReactNode
  /** The compact "what's about to happen" review -- label/value rows. */
  items?: ConfirmReviewItem[]
  /** Rare extra body content for callers that need more than items. */
  children?: ReactNode
  /** Optional footnote (e.g. "You can undo this immediately after"). */
  note?: ReactNode
  confirmLabel?: ReactNode
  /** A second way to confirm, before the first and as strong: both are one tap and neither is chosen for the person. */
  otherConfirm?: { label: ReactNode; onConfirm: () => void }
  cancelLabel?: ReactNode
  /** Red banner + red confirm button, for destructive actions. */
  danger?: boolean
  /** Disables both buttons and shows the working label while the action runs. */
  working?: boolean
  workingLabel?: ReactNode
  /** Independently disables Confirm (e.g. a required reason not yet filled). */
  confirmDisabled?: boolean
  /** Explicit stacking for prompts opened from another modal. */
  layer?: ConfirmDialogLayer
  /**
   * Native confirm() keyboard parity, opt-in: Confirm takes focus on open so
   * Enter answers yes -- except a `danger` dialog focuses Cancel, so a held
   * Enter or a scanner's trailing Enter cannot confirm a delete. Opt-in
   * because a dialog that carries its own input (a required reason) must keep
   * focus and Enter in that field.
   * useConfirmDialog turns it on.
   */
  keyboard?: boolean
  /**
   * Given by a dialog with fields of its own (a required note): true once something is typed. It then holds focus,
   * Tab and Escape like a form window, and closing asks before the typed words are lost.
   */
  typed?: boolean
  onConfirm: () => void
  onClose: () => void
  t?: Translate
}

export default function ConfirmDialog({
  title,
  message,
  items,
  children,
  note,
  confirmLabel,
  otherConfirm,
  cancelLabel,
  danger = false,
  working = false,
  workingLabel,
  confirmDisabled = false,
  layer,
  keyboard = false,
  typed,
  onConfirm,
  onClose,
  t,
}: ConfirmDialogProps) {
  const inheritedLayer = useContext(ConfirmDialogLayerContext)
  const resolvedLayer = layer || inheritedLayer
  const T = (key: string, fallback: string): string => {
    const value = t?.(key)
    return value && value !== key ? value : fallback
  }

  const primaryActionClass = `flex items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium text-white disabled:opacity-40 ${
    danger ? 'bg-red-600 hover:bg-red-700' : 'bg-blue-600 hover:bg-blue-700'
  }`

  return (
    <Modal
      title={title}
      onClose={onClose}
      size="sm"
      layer={resolvedLayer}
      closeDisabled={working}
      question
      keyboard={typed !== undefined}
      unsavedChanges={typed === undefined ? 'read-only' : { dirty: typed }}>
      <div className="space-y-4 text-sm text-gray-700 dark:text-gray-300">
        {danger ? (
          <div className="ui-error flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <Sentences text={message || T('are_you_sure', 'Are you sure?')} />
            </div>
          </div>
        ) : message ? (
          <p className="font-medium text-gray-900 dark:text-gray-100"><Sentences text={message} /></p>
        ) : null}

        {items && items.length ? (
          <dl className="divide-y divide-gray-100 rounded-lg border border-gray-200 dark:divide-gray-700/60 dark:border-gray-700">
            {items.map((item, index) => (
              <div key={index} className="flex items-start justify-between gap-3 px-3 py-2">
                <dt className="max-w-[45%] shrink-0 break-words text-xs text-gray-500 dark:text-gray-400">{item.label}</dt>
                <dd className="min-w-0 break-words text-right font-medium text-gray-900 dark:text-gray-100">{item.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        {children}

        {note ? <p className="text-xs text-gray-500 dark:text-gray-400"><Sentences text={note} /></p> : null}

        <div className="sticky bottom-0 -mx-3 -mb-3 flex gap-3 border-t border-gray-200 bg-white px-3 pb-3 pt-4 sm:-mx-4 sm:-mb-4 sm:px-4 sm:pb-4 dark:border-gray-700 dark:bg-gray-800">
          {otherConfirm ? (
            <button type="button" onClick={otherConfirm.onConfirm} disabled={working || confirmDisabled} className={`${primaryActionClass} min-w-0 flex-1 break-words`}>{otherConfirm.label}</button>
          ) : null}
          <button
            type="button"
            onClick={onConfirm}
            autoFocus={keyboard && !danger}
            disabled={working || confirmDisabled}
            className={`${primaryActionClass} min-w-0 flex-1 break-words`}
          >
            {working ? (workingLabel || T('saving', 'Saving...')) : (confirmLabel || T('confirm', 'Confirm'))}
          </button>
          <button
            type="button"
            onClick={onClose}
            autoFocus={keyboard && danger}
            disabled={working}
            className="min-w-0 break-words rounded-lg border border-gray-300 px-4 py-2 text-sm text-gray-600 disabled:opacity-40 dark:border-gray-600 dark:text-gray-300"
          >
            {cancelLabel || T('cancel', 'Cancel')}
          </button>
        </div>
      </div>
    </Modal>
  )
}
