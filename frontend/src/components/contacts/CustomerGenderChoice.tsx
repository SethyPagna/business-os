import Sentences from '../shared/Sentences.tsx'
import { RequiredMark } from '../shared/fieldMarks.tsx'

// value undefined = nothing tapped yet; '' = "Not known". Used by the customer form and the till's Add customer box.
export default function CustomerGenderChoice({ id, t, value, required, error = '', labelClassName = 'mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300', onChoose }: {
  id: string
  t?: (key: string) => string | undefined
  value: string | undefined
  required: boolean
  error?: string
  labelClassName?: string
  onChoose: (value: string) => void
}) {
  const tr = (key: string, fallback: string) => {
    const text = typeof t === 'function' ? t(key) : null
    return text && text !== key ? text : fallback
  }
  return (
    <div>
      <span className={labelClassName}>{tr('gender', 'Gender')}<RequiredMark show={required} /></span>
      <div id={id} tabIndex={-1} role="radiogroup" aria-label={tr('gender', 'Gender')} aria-required={required || undefined} aria-invalid={error ? true : undefined} className={`grid grid-cols-4 gap-1 rounded-lg border p-0.5 ${error ? 'border-red-600' : 'border-transparent'}`}>
        {([['male', 'male', 'Male'], ['female', 'female', 'Female'], ['other', 'other', 'Other'], ['', 'not_known', 'Not known']] as const).map(([option, key, fallback]) => {
          const chosen = value !== undefined && value.trim().toLowerCase() === option
          return (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={chosen}
              className={`min-h-11 rounded-lg border px-1 py-1 text-xs font-medium leading-relaxed lg:min-h-10 ${chosen ? 'border-blue-600 bg-blue-600 text-white' : 'border-gray-300 text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700'}`}
              onClick={() => onChoose(option)}
            >
              {tr(key, fallback)}
            </button>
          )
        })}
      </div>
      {error ? <p role="alert" className="ui-error-field mt-1"><Sentences text={error} /></p> : null}
    </div>
  )
}
