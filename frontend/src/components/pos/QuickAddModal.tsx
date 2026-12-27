import { useId, type ReactNode } from 'react'
import X from 'lucide-react/dist/esm/icons/x.js'
import UnsavedChangesPrompt from '../shared/UnsavedChangesPrompt.tsx'
import { useFormDirty } from '../../utils/formDirty.ts'
import { useCloseGuard } from '../../utils/useCloseGuard.ts'
import { useVisualViewportInset } from '../../utils/useVisualViewportInset.ts'

type QuickAddModalProps = {
  title: ReactNode
  children: ReactNode
  onSave: () => void
  onClose: () => void
  saving?: boolean
  saveDisabled?: boolean
  // S4-21: the form values the fields edit. REQUIRED so a new caller cannot
  // ship an unguarded quick-add; the baseline is the first render (the modal
  // only mounts while open), so a prefilled field is not "dirty".
  formValue: unknown
  t?: (key: string) => string
}

export default function QuickAddModal({ title, children, onSave, onClose, saving = false, saveDisabled = false, formValue, t }: QuickAddModalProps) {
  useVisualViewportInset()
  const { dirty } = useFormDirty(formValue)
  const titleId = useId()
  // The X and Cancel share one guarded close; saving blocks both already.
  const guard = useCloseGuard({ dirty }, onClose)
  const requestClose = guard.requestClose
  const T = (key: string, fallback: string) => (typeof t === 'function' ? t(key) : fallback)
  return (
    <div className="keyboard-room window-close-room fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="window-close-above flex w-full max-w-md flex-col rounded-2xl bg-white shadow-2xl dark:bg-gray-800 fade-in">
        <div className="flex items-center justify-between px-5 py-1.5 [@media(min-height:500px)]:pt-5 [@media(min-height:500px)]:pb-4 border-b border-gray-200 dark:border-gray-700">
          <h2 id={titleId} className="text-base font-bold text-gray-900 dark:text-white">{title}</h2>
          <button
            type="button"
            onClick={requestClose}
            disabled={saving}
            aria-label={T('close', 'Close')}
            className="window-close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {/* On a phone held sideways the keyboard leaves room for one field and its name: there the head is low and Save stands after the fields, not on
            them. Elsewhere a field that takes the focus comes to rest above the Save row. */}
        <div className="overflow-auto p-5 space-y-3 [@media(min-height:500px)]:scroll-pb-24">
          {children}
          {/* Sticky footer, same pattern as ProductForm.tsx/FeeForm.tsx's
              own fix. -mx-5 -mb-5 cancels this scroll area's own p-5. */}
          <div className="[@media(min-height:500px)]:sticky bottom-0 -mx-5 -mb-5 flex gap-3 border-t border-gray-200 bg-white px-5 pb-5 pt-4 dark:border-gray-700 dark:bg-gray-800">
            <button type="button" className="btn-primary flex-1" onClick={onSave} disabled={saving || saveDisabled}>
              {saving ? T('saving_label', 'Saving...') : T('save', 'Save')}
            </button>
            <button
              type="button"
              className="btn-secondary disabled:cursor-not-allowed disabled:opacity-50"
              onClick={requestClose}
              disabled={saving}
            >
              {T('cancel', 'Cancel')}
            </button>
          </div>
        </div>
      </div>
      <UnsavedChangesPrompt guard={guard} />
    </div>
  )
}
