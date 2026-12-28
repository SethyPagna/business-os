import { parseDelimitedRows } from '../../utils/csvImport.ts'
import { reportUtcBound } from '../../utils/businessTimeBounds.ts'

// The headings our own export writes, in both languages, and the column the import reads. "Contact options" is written for people and
// is no import column: its name here must not be `contact_options`, which the import would store as the address.
const HEADINGS: Record<string, string> = {
  'added': 'created_date', 'contact options': 'options_shown', 'area / zone': 'area', 'membership number': 'membership_number', 'contact person': 'contact_person',
  'ឈ្មោះ': 'name', 'លេខសមាជិក': 'membership_number', 'ទូរស័ព្ទ': 'phone', 'អ៊ីមែល': 'email', 'ភេទ': 'gender', 'ជម្រើសទំនាក់ទំនង': 'options_shown',
  'កំណត់ចំណាំ': 'notes', 'បានបន្ថែម': 'created_date', 'ក្រុមហ៊ុន': 'company', 'អ្នកទំនាក់ទំនង': 'contact_person', 'អាសយដ្ឋាន': 'address', 'តំបន់': 'area',
}
export const importColumnOf = (heading: string): string | undefined => HEADINGS[heading.replace(/^\uFEFF/, '').trim().toLowerCase()]

const SHOWN_TIME = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}:\d{2})$/
/** "05/08/2026 10:30", shop time, as the export writes it. Read as it stands, day and month would change places. */
const exportedTime = (cell: string): string => {
  const [, day, month, year, time] = SHOWN_TIME.exec(cell.trim()) ?? []
  const utc = day ? reportUtcBound(`${year}-${month}-${day}`, time) : null
  return utc ? `${utc.replace(' ', 'T')}Z` : cell
}
const quoted = (cell: string) => `"${cell.replaceAll('"', '""')}"`

/** A file written by our own contact export, with the headings and times the import reads. Any other file comes back untouched. */
export function readableContactFile(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? ''
  if (!(parseDelimitedRows(firstLine)[0] ?? []).some((heading) => importColumnOf(heading))) return text
  const [headings = [], ...rows] = parseDelimitedRows(text)
  // A column somebody filled with the import's own form of the options stays that column.
  const isStoredForm = (index: number) => rows.some((row) => /^\s*\[\s*\{/.test(row[index] ?? ''))
  const columns = headings.map((heading, index) => {
    const column = importColumnOf(heading) ?? heading
    return column === 'options_shown' && isStoredForm(index) ? 'contact_options' : column
  })
  const times = headings.map((heading, index) => columns[index] === 'created_date' && importColumnOf(heading) !== undefined)
  return [columns, ...rows.map((row) => row.map((cell, index) => (times[index] ? exportedTime(cell) : cell)))]
    .map((row) => row.map(quoted).join(',')).join('\r\n')
}
