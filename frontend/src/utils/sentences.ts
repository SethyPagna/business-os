/**
 * The sentences of a text, so that a text with several can be shown one per numbered row (owner, 25 Dec 2026). English ends a sentence at . ! ? followed by a space and a capital letter
 * or a digit; Khmer at ។ ! ?, with or without a space. A dot inside a decimal, an address, a file name, a time, an abbreviation or a name ends nothing. A text with one sentence comes back as it is.
 */
export function splitSentences(text: string): string[] {
  const parts: string[] = []
  let start = 0
  for (const match of text.matchAll(END)) {
    const end = match.index! + match[0].length
    const before = text.slice(start, match.index! + 1)
    if (unclosed(text.slice(start, end)) || !ends(match[0], before, text.slice(end))) continue
    parts.push(text.slice(start, end).trim())
    start = end
  }
  if (!parts.length) return [text]
  const rest = text.slice(start).trim()
  if (rest) parts.push(rest)
  return parts.length > 1 ? parts : [text]
}

// A run of terminators with the quotes and brackets that close over it.
const END = /[.!?។៕]+["'”’)\]]*/g
const NEXT_LATIN = /^\s+["'“‘([]?[A-Z0-9]/
const NEXT_KHMER = /^\s*["'“‘([]?[ក-៿]/
// Abbreviations, initials and dotted names (L.A., e.l.f., e.g.) whose dot ends nothing, even before a capital or a digit.
const ABBREVIATION = /(^|[\s("'“‘-])(No|no|eg|vs|approx|incl|excl|min|Min|max|Max|qty|Qty|Mr|Mrs|Ms|Dr|St|Co|Ltd|Vit|Vol|Tel|ឧ|[A-Z]|[A-Za-z](\.[A-Za-z])+)\.$/

// A bracket or a quotation mark still open: the mark is inside it and ends no sentence yet.
const PAIRS = [['(', ')'], ['[', ']'], ['“', '”'], ['«', '»']]
const count = (text: string, mark: string): number => text.split(mark).length - 1
const unclosed = (text: string): boolean => PAIRS.some(([open, close]) => count(text, open) > count(text, close)) || count(text, '"') % 2 === 1

function ends(mark: string, before: string, after: string): boolean {
  // "។ល។" is the Khmer "etc.".
  if (/[។៕]/.test(mark)) return !after.startsWith('ល។') && !before.endsWith('។ល។')
  if (NEXT_KHMER.test(after)) return /[!?]/.test(mark)
  if (!NEXT_LATIN.test(after)) return false
  if (mark[0] !== '.') return true
  // "1. Scan the barcode" is the number of a row, and "https://... URL" an address: neither ends a sentence.
  return !ABBREVIATION.test(before) && !before.endsWith('/.') && !/(^|\n)\s*\d+\.$/.test(before)
}
