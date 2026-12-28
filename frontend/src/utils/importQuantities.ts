// The one reader of a quantity cell for every file import: products, stock files, stock sheets, sales and dated counts.
// The page carries the same text in frontend/src/utils/importQuantities.ts; cloudflare/scripts/test-import-quantities-pure.cjs
// compares the two files, so a sheet can never read one way on the page and another way on the server.
//
// An empty cell says nothing: stock stays as it is. A cell that is not plainly a number is refused, never turned into 0.
// "1,200" is 1200 only when its own column proves that the comma groups thousands (quantityColumnForm).

export type ImportQuantity =
  | { kind: 'blank' }
  | { kind: 'number'; value: number }
  | { kind: 'refused'; reason: 'unreadable' | 'negative'; shown: string }

/** What a column's cells prove about the comma: 'thousands' only with proof and without one contradicting cell. */
export type QuantityColumnForm = 'thousands' | 'unknown'
export type QuantityColumnEvidence = { proved?: boolean; broken?: boolean }

const DIGIT_ZEROS = [0x17e0, 0x0660, 0x06f0]

export function quantityCellText(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u17E0-\u17E9\u0660-\u0669\u06F0-\u06F9]/g, (char) => {
      const code = char.charCodeAt(0)
      const zero = DIGIT_ZEROS.find((start) => code >= start && code <= start + 9)
      return zero === undefined ? char : String(code - zero)
    })
    .replace(/[\u00A0\u200B-\u200D\u2060\uFEFF]/g, ' ')
    .trim()
    // Excel's "keep this as text" mark.
    .replace(/^'(?=[\d.,+(-])/, '')
}

const PLAIN = /^\+?(?:\d+(?:\.\d*)?|\.\d+)$/
// "1.200" can be 1200 or 1.2, exactly like "1,200". A fraction is not written with a closing 0; "1.125" and "0.500" are clear.
const UNCLEAR_POINT = /^\+?[1-9]\d{0,2}\.\d{2}0$/
const NEGATIVE = /^(?:-\s*[\d.,]*\d[\d.,]*|\([\d.,]*\d[\d.,]*\))$/
const GROUPED = /^\+?[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/

/** Adds one cell to what its column proves. */
export function addQuantityEvidence(evidence: QuantityColumnEvidence, value: unknown): QuantityColumnEvidence {
  const text = quantityCellText(value).replace(/^-\s*/, '')
  if (text.includes(',')) {
    if (!GROUPED.test(text)) return evidence.broken ? evidence : { ...evidence, broken: true }
    // Two groups, or a group and a decimal point, can only be thousands.
    const provesItself = (text.match(/,/g) || []).length > 1 || text.includes('.')
    return provesItself && !evidence.proved ? { ...evidence, proved: true } : evidence
  }
  // A point followed by one, two or more than three digits is a decimal point, so the comma is not one.
  if (/^\+?\d+\.(?:\d{1,2}|\d{4,})$/.test(text) && !evidence.proved) return { ...evidence, proved: true }
  return evidence
}

export function quantityFormOf(evidence: QuantityColumnEvidence | null | undefined): QuantityColumnForm {
  return evidence?.proved && !evidence.broken ? 'thousands' : 'unknown'
}

export function quantityColumnForm(values: readonly unknown[]): QuantityColumnForm {
  let evidence: QuantityColumnEvidence = {}
  for (const value of values) evidence = addQuantityEvidence(evidence, value)
  return quantityFormOf(evidence)
}

/** Every header a file import reads a quantity from, after header normalization. */
export const IMPORT_QUANTITY_COLUMNS = ['stock_quantity', 'quantity', 'returned_quantity', 'shop', 'warehouse', 'store'] as const
export type QuantityEvidenceByColumn = Record<string, QuantityColumnEvidence>

export function addRowQuantityEvidence(evidence: QuantityEvidenceByColumn, row: Record<string, unknown>): QuantityEvidenceByColumn {
  let next = evidence
  for (const column of IMPORT_QUANTITY_COLUMNS) {
    if (row[column] == null || row[column] === '') continue
    const before = next[column] ?? {}
    const after = addQuantityEvidence(before, row[column])
    if (after !== before) next = { ...next, [column]: after }
  }
  return next
}

/** Rows of a file whose own column proves the comma carry the plain number from here on; every other cell stays as typed. */
export function settleQuantityRow<T extends Record<string, unknown>>(row: T, evidence: QuantityEvidenceByColumn): T {
  let next = row
  for (const column of IMPORT_QUANTITY_COLUMNS) {
    if (row[column] == null || quantityFormOf(evidence[column]) !== 'thousands') continue
    const text = quantityCellText(row[column])
    if (GROUPED.test(text.replace(/^-\s*/, ''))) next = { ...next, [column]: text.replace(/,/g, '') }
  }
  return next
}

export function rowHasGroupedQuantity(row: Record<string, unknown>): boolean {
  return IMPORT_QUANTITY_COLUMNS.some((column) => row[column] != null && String(row[column]).includes(','))
}

export function readImportQuantity(
  value: unknown,
  options: { form?: QuantityColumnForm; allowNegative?: boolean } = {},
): ImportQuantity {
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 1e9 && (value >= 0 || options.allowNegative)) {
    return { kind: 'number', value }
  }
  const text = quantityCellText(value)
  if (!text) return { kind: 'blank' }
  const shown = text.slice(0, 40)
  const negative = NEGATIVE.test(text)
  if (negative && !options.allowNegative) return { kind: 'refused', reason: 'negative', shown }
  let digits = negative ? text.replace(/[()\s-]/g, '') : text
  if (options.form === 'thousands' && GROUPED.test(digits)) digits = digits.replace(/,/g, '')
  const parsed = PLAIN.test(digits) && !UNCLEAR_POINT.test(digits) ? Number(digits) : Number.NaN
  // A barcode pasted into the quantity column is not a count.
  if (!Number.isFinite(parsed) || parsed >= 1e9) return { kind: 'refused', reason: 'unreadable', shown }
  return { kind: 'number', value: negative && parsed !== 0 ? -parsed : parsed }
}

/** The English sentence of a refused quantity; the packs say it under the code of the same name. */
export const IMPORT_QUANTITY_REFUSAL_CODES = { unreadable: 'import_quantity_unreadable', negative: 'import_quantity_negative' } as const
export function importQuantityRefusal(refused: { reason: 'unreadable' | 'negative'; shown: string }): { code: string; message: string; params: { value: string } } {
  return {
    code: IMPORT_QUANTITY_REFUSAL_CODES[refused.reason],
    message: refused.reason === 'negative'
      ? `Quantity "${refused.shown}" is below zero. Type 0 or more.`
      : `Quantity "${refused.shown}" is not a clear number. Type digits only, for example 1200.`,
    params: { value: refused.shown },
  }
}
