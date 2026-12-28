import { normalizeCsvKey, parseDelimitedRows } from '../../utils/csvImport.ts'
import { reportUtcBound } from '../../utils/businessTimeBounds.ts'

// The headings our own export writes, in both languages, and the column the import reads. "Contact options" is written for people and
// is no import column: its name here must not be `contact_options`, which the import would store as the address.
const HEADINGS: Record<string, string> = {
  'added': 'created_date', 'contact options': 'options_shown', 'area / zone': 'area', 'membership number': 'membership_number', 'contact person': 'contact_person',
  'ឈ្មោះ': 'name', 'លេខសមាជិក': 'membership_number', 'ទូរស័ព្ទ': 'phone', 'អ៊ីមែល': 'email', 'ភេទ': 'gender', 'ជម្រើសទំនាក់ទំនង': 'options_shown',
  'កំណត់ចំណាំ': 'notes', 'បានបន្ថែម': 'created_date', 'ក្រុមហ៊ុន': 'company', 'អ្នកទំនាក់ទំនង': 'contact_person', 'អាសយដ្ឋាន': 'address', 'តំបន់': 'area',
}
const GENDERS: Record<string, string> = { 'ប្រុស': 'male', 'ស្រី': 'female', 'ផ្សេងទៀត': 'other', 'មិនបានបញ្ជាក់': '' }
export const importColumnOf = (heading: string): string | undefined => HEADINGS[heading.replace(/^\uFEFF/, '').trim().toLowerCase()]

/** "05/08/2026 10:30", shop time, day first, as the export writes it; Excel drops the zeros when it saves the file. */
const SHOWN_TIME = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?: (\d{1,2}):(\d{2})(?::\d{2})?)?$/
const isShownTime = (cell: string) => SHOWN_TIME.test(cell.trim())
const twoDigits = (value = '0') => value.padStart(2, '0')
// Read as it stands, day and month would change places. A cell that is no time stays out: a wrong join date is worse than none.
const exportedTime = (cell: string): string => {
  const [, day, month, year, hour, minute] = SHOWN_TIME.exec(cell.trim()) ?? []
  if (!day) return /^\d{4}-\d{2}-\d{2}/.test(cell.trim()) ? cell : ''
  const utc = reportUtcBound(`${year}-${twoDigits(month)}-${twoDigits(day)}`, `${twoDigits(hour)}:${twoDigits(minute)}`)
  return utc ? `${utc.replace(' ', 'T')}Z` : ''
}
const quoted = (cell: string) => `"${cell.replaceAll('"', '""')}"`
const headingsOf = (text: string): string[] => parseDelimitedRows(text.split(/\r?\n/, 1)[0] ?? '')[0] ?? []

/**
 * A file written by our own contact export, with the headings, times and genders the import reads. Any other file comes back untouched.
 * `optionsLeftOut`: the file shows contact options, which cannot be read back.
 */
export function readableContactFile(text: string): { text: string; optionsLeftOut: boolean } {
  if (!headingsOf(text).some((heading) => importColumnOf(heading))) return { text, optionsLeftOut: false }
  const [headings = [], ...rows] = parseDelimitedRows(text)
  const cells = (index: number) => rows.map((row) => row[index] ?? '')
  const taken = new Set(headings.map(normalizeCsvKey))
  const columns = headings.map((heading, index) => {
    const column = importColumnOf(heading)
    if (!column) return heading
    // A column somebody filled with the import's own form of the options is that column.
    if (column === 'options_shown') return cells(index).some((cell) => /^\s*\[\s*\{/.test(cell)) ? 'contact_options' : column
    // The import's own column wins over ours, and "Added" is ours only when it holds our times.
    if (taken.has(column) || (column === 'created_date' && !cells(index).some(isShownTime))) return heading
    taken.add(column)
    return column
  })
  if (columns.every((column, index) => column === headings[index])) return { text, optionsLeftOut: false }
  const read = columns.map((column, index) => (column === headings[index] ? (cell: string) => cell
    : column === 'created_date' ? exportedTime : column === 'gender' ? (cell: string) => GENDERS[cell.trim()] ?? cell : (cell: string) => cell))
  return {
    text: [columns, ...rows.map((row) => row.map((cell, index) => read[index]?.(cell) ?? cell))].map((row) => row.map(quoted).join(',')).join('\r\n'),
    optionsLeftOut: columns.some((column, index) => column === 'options_shown' && cells(index).some((cell) => cell.trim() !== '')),
  }
}

const KEPT_WHEN_MISSING = ['phone', 'email', 'gender', 'company', 'contact_person', 'area', 'notes']
/**
 * What replacing saved contacts with this file may do. A column the file does not have must not empty what is saved: those fields are kept.
 * The address and the contact options are one saved value, also holding the phone: without them in the file, replacing is refused.
 */
export function replaceRules(text: string): { refused: boolean; keep: Record<string, 'keep_existing'> } {
  const columns = new Set(headingsOf(text).map(normalizeCsvKey))
  const stored = columns.has('contact_options')
  const hasAddress = stored || [...columns].some((column) => /^(address|area|contact_(address|area)(_\d+)?)$/.test(column))
  const missing = KEPT_WHEN_MISSING.filter((column) => !columns.has(column) && !(stored && ['phone', 'email', 'contact_person', 'area'].includes(column)))
  return { refused: !hasAddress || (columns.has('options_shown') && !stored), keep: Object.fromEntries(missing.map((column) => [column, 'keep_existing' as const])) }
}
