import { fillCount, importQuantityText } from './importPlan.ts'

type TranslateFn = (key: string) => string | undefined

/** What the server found: saved values of known contacts whose cell in the file is empty. */
export interface ImportEmptied {
  values: number
  contacts: number
  /** Stands for exactly these rows. The answer names it, so it counts for no other list. */
  list: string
  rows: Array<{ row: number; name: string; fields: string[] }>
  answer?: EmptyCellsAnswer | null
}
export type EmptyCellsAnswer = 'keep' | 'empty'

// The server's name of a field, the pack key of its word, and the word itself.
const FIELDS: Record<string, [string, string]> = {
  phone: ['phone', 'Phone'], email: ['email', 'Email'], gender: ['gender', 'Gender'], company: ['company', 'Company'], contact_person: ['contact_person', 'Contact Person'], area: ['area', 'Area'],
  address: ['address', 'Address'], contact_options: ['resolve_contact_options', 'Contact options'], notes: ['notes', 'Notes'],
}

/** "This file would empty 37 saved values of 12 contacts." */
export function emptyCellsSentence(emptied: Pick<ImportEmptied, 'values' | 'contacts'>, tr: (key: string, fallback: string) => string): string {
  const sentence = emptied.values === 1 ? tr('import_empty_cells_title_one', 'This file would empty 1 saved value of 1 contact.')
    : emptied.contacts === 1 ? tr('import_empty_cells_title_one_contact', 'This file would empty {values} saved values of 1 contact.')
      : tr('import_empty_cells_title', 'This file would empty {values} saved values of {contacts} contacts.')
  return fillCount(sentence, { values: importQuantityText(emptied.values), contacts: importQuantityText(emptied.contacts) })
}

/** Before a contact file is applied: the saved values its empty cells would empty, and whether they stay. */
export default function ImportEmptyCells({ emptied, answer, onAnswer, t, disabled = false }: {
  emptied: ImportEmptied
  answer: EmptyCellsAnswer
  onAnswer: (answer: EmptyCellsAnswer) => void
  t?: TranslateFn
  disabled?: boolean
}) {
  const tr = (key: string, fallback: string): string => {
    const value = t?.(key)
    return value && value !== key ? value : fallback
  }
  const rest = emptied.contacts - emptied.rows.length
  const choices: Array<[EmptyCellsAnswer, string]> = [['keep', tr('import_empty_cells_keep', 'Keep them')], ['empty', tr('import_empty_cells_empty', 'Empty them')]]
  return (
    <section className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs dark:border-amber-900/60 dark:bg-amber-950/30">
      <h4 className="font-semibold">
        {emptyCellsSentence(emptied, tr)}
      </h4>
      <ul className="ml-4 mt-0.5 max-h-40 overflow-y-auto">
        {emptied.rows.map((row) => (
          <li key={row.row} className="break-words">{tr('row', 'Row')} {row.row} · {row.name} · {[...new Set(row.fields)].map((field) => tr(...(FIELDS[field] ?? [field, field]))).join(', ')}</li>
        ))}
      </ul>
      {rest > 0 ? <p className="ml-4 mt-1">{fillCount(tr('import_plan_more', 'and {count} more'), { count: importQuantityText(rest) })}</p> : null}
      <div className="mt-2 flex flex-wrap gap-2">
        {choices.map(([value, label]) => (
          <button key={value} type="button" aria-pressed={answer === value} disabled={disabled} onClick={() => onAnswer(value)}
            className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium ${answer === value
              ? 'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
              : 'border-gray-300 bg-white text-gray-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-200'}`}>
            {label}
          </button>
        ))}
      </div>
    </section>
  )
}
