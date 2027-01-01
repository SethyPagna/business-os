import { useContext } from 'react'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import { AppContext } from '../../app/AppContextCore.tsx'

// The arrow at the right of a field that has choices. A phone draws no arrow for a field of its own, so the app draws one.
// Out of the tab order: the keyboard opens the same list with the arrow keys.
export default function FieldArrow({ open, controls, onToggle }: { open: boolean; controls: string; onToggle: () => void }) {
  const t = (useContext(AppContext) as { t?: (key: string) => string } | null)?.t
  const word = t?.('show_choices')
  return (
    <button
      type="button"
      tabIndex={-1}
      data-field-arrow=""
      className="suggest-arrow"
      aria-label={word && word !== 'show_choices' ? word : 'Show choices'}
      aria-expanded={open}
      aria-controls={controls}
      // The field keeps the focus (and the phone its keyboard), so a tap here cannot close what it opens.
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => { event.preventDefault(); onToggle() }}
    >
      <ChevronDown className={`h-4 w-4 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
    </button>
  )
}
