// Ported from backend/src/importParsing.ts (Khmer/Arabic-Indic digit
// normalization, thousands/decimal separator detection, currency-noise
// stripping) plus backend/src/money.ts's normalizePriceValue. Exact
// behavioral port -- no native/Node dependencies in the original either.

import { MAX_MONEY_ABS, roundMoney2, roundMoney4, sellingPriceCeilCent } from './moneyPrecision'

const KHMER_ZERO = 0x17e0
const ARABIC_INDIC_ZERO = 0x0660
const EXTENDED_ARABIC_INDIC_ZERO = 0x06f0

function normalizeDigit(char: string): string {
  const code = char.charCodeAt(0)
  if (code >= KHMER_ZERO && code <= KHMER_ZERO + 9) return String(code - KHMER_ZERO)
  if (code >= ARABIC_INDIC_ZERO && code <= ARABIC_INDIC_ZERO + 9) return String(code - ARABIC_INDIC_ZERO)
  if (code >= EXTENDED_ARABIC_INDIC_ZERO && code <= EXTENDED_ARABIC_INDIC_ZERO + 9) return String(code - EXTENDED_ARABIC_INDIC_ZERO)
  return char
}

export function normalizeNumericText(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u17E0-\u17E9\u0660-\u0669\u06F0-\u06F9]/g, normalizeDigit)
    .replace(/\u00A0/g, ' ')
    .trim()
}

function removeCurrencyNoise(value: unknown): string {
  return normalizeNumericText(value)
    .replace(/[\u17DB$€£¥₩฿]|(?:usd|khr|riel|reil|dollar|dollars)/gi, '')
    .replace(/[^\d.,+\-\s()]/g, '')
    .trim()
}

function normalizeNumberSeparators(value: unknown): string {
  let text = removeCurrencyNoise(value)
  if (!text) return ''
  const negativeByParens = /^\(.*\)$/.test(text)
  text = text.replace(/[()]/g, '')
  const negative = negativeByParens || /^-/.test(text)
  text = text.replace(/[+-]/g, '').replace(/\s+/g, ' ')
  const lastDot = text.lastIndexOf('.')
  const lastComma = text.lastIndexOf(',')
  let decimalSeparator = ''
  if (lastDot >= 0 && lastComma >= 0) {
    decimalSeparator = lastDot > lastComma ? '.' : ','
  } else if (lastComma >= 0) {
    const after = text.slice(lastComma + 1).replace(/\D/g, '')
    const before = text.slice(0, lastComma)
    const hasSpaceGrouping = /\d\s+\d/.test(before)
    const commaCount = (text.match(/,/g) || []).length
    const looksLikeThousands = (!hasSpaceGrouping && commaCount === 1 && after.length === 3 && before.replace(/\D/g, '').length <= 3) || /^\d{1,3}(?:,\d{3}){2,}$/.test(text)
    decimalSeparator = looksLikeThousands ? '' : ','
  } else if (lastDot >= 0) {
    const after = text.slice(lastDot + 1).replace(/\D/g, '')
    const dotCount = (text.match(/\./g) || []).length
    const looksLikeThousands = dotCount > 1 && after.length === 3
    decimalSeparator = looksLikeThousands ? '' : '.'
  }
  let normalized = ''
  for (const char of text) {
    if (/\d/.test(char)) normalized += char
    else if (decimalSeparator && char === decimalSeparator) normalized += '.'
  }
  if (!normalized) return ''
  return `${negative ? '-' : ''}${normalized}`
}

export function parseImportNumericValue(
  value: unknown,
  fallbackValue = 0,
  options: { allowNegative?: boolean; field?: string; strict?: boolean } = {},
): number {
  const { allowNegative = false, field = 'number', strict = false } = options
  if (value === undefined || value === null || String(value).trim() === '') return fallbackValue
  const normalized = normalizeNumberSeparators(value)
  const parsed = normalized ? Number(normalized) : Number.NaN
  if (!Number.isFinite(parsed)) {
    if (strict) throw new Error(`Invalid ${field}`)
    return fallbackValue
  }
  if (!allowNegative && parsed < 0) {
    if (strict) throw new Error(`${field} cannot be negative`)
    return fallbackValue
  }
  return parsed
}

export function normalizeImportMoney(value: unknown, fallbackValue = 0): number {
  // Legacy sale imports retain their existing policy until versioned sale
  // settlement is activated. Cost writers opt into the explicit helper below.
  const parsed = parseImportNumericValue(value, fallbackValue)
  return parsed >= 0 ? Math.ceil(parsed * 100 - 1e-9) / 100 : Math.floor(parsed * 100 + 1e-9) / 100
}

// A cost cell that is blank, absent or unreadable is UNKNOWN: pass fallbackValue null to get null back (never
// 0, which is a recorded free cost). A typed 0 still returns 0.
export function normalizeImportCost4(value: unknown, fallbackValue: number): number
export function normalizeImportCost4(value: unknown, fallbackValue: null): number | null
export function normalizeImportCost4(value: unknown): number
export function normalizeImportCost4(value: unknown, fallbackValue: number | null = 0): number | null {
  if (fallbackValue === null) {
    const parsed = parseImportNumericValue(value, Number.NaN)
    return Number.isFinite(parsed) ? roundMoney4(parsed) : null
  }
  return roundMoney4(parseImportNumericValue(value, fallbackValue))
}

/** Catalog selling/wholesale defaults only; round original input directly. */
export function normalizeImportSellingPrice(value: unknown, fallbackValue = 0): number {
  return sellingPriceCeilCent(parseImportNumericValue(value, fallbackValue))
}

/** The lines a refusal names, for its sentence. Not under "rows" or "lines": an answer blanks text there for people who may not see costs. */
export function refusedRowNumbers(rows: readonly number[]): { row_numbers: string } {
  return { row_numbers: rows.slice(0, 20).join(', ') + (rows.length > 20 ? ', ...' : '') }
}

export function parseImportCost(value: unknown): number | null | 'invalid' {
  // Characters nobody sees leave a cell empty (importEngine.ts isBlankCell).
  if (/^(?:null)?$/i.test(String(value ?? '').replace(/[\u00A0\u200B-\u200D\u2060\uFEFF]/g, ' ').trim())) return null
  const text = normalizeNumericText(value).replace(/[\u17DB$€£¥₩฿]|(?:usd|khr|riel|reil|dollars?)/gi, '').trim()
  if (!/^[+\-]?[\d.,\s]+$/.test(text) || !/\d/.test(text)) return 'invalid'
  const number = parseImportNumericValue(value, NaN)
  if (!Number.isFinite(number) || number < 0 || number > MAX_MONEY_ABS || !Number.isSafeInteger(Math.round(number * 10000))) return 'invalid'
  try { return roundMoney4(number) } catch { return 'invalid' }
}

/**
 * True when a figure from a file is the stored figure as this app writes it into an export: a price raised to the next cent,
 * a cost to the nearest one. Such a cell changes nothing: 2.17 beside a stored 2.161 is the same price come back.
 */
export function isStoredAmountAsShown(stored: unknown, given: unknown): boolean {
  if (typeof given !== 'number') return false
  const kept = Number(stored ?? 0)
  if (!Number.isFinite(kept) || kept < 0) return false
  try { return given === roundMoney2(kept) || given === sellingPriceCeilCent(kept) } catch { return false }
}

/**
 * The product export writes what every branch held (Branch_Stock_JSON) beside Stock_Quantity, so a file that comes back says
 * itself whether anyone changed the figure. null: not an exported row. `single`: at most one branch held stock, so the figure
 * can only mean that branch.
 */
export function exportedStockCell(row: Record<string, unknown>, quantity: number): { untouched: boolean; single: boolean } | null {
  let branches: Array<{ branch_name?: unknown; quantity?: unknown }>
  try { branches = JSON.parse(String(row.branch_stock_json ?? '')) } catch { return null }
  if (!Array.isArray(branches)) return null
  const held = (list: typeof branches) => list.reduce((sum, branch) => sum + (Number(branch?.quantity) || 0), 0)
  const named = String(row.branch ?? '').trim().toLowerCase()
  const own = branches.filter((branch) => String(branch?.branch_name ?? '').trim().toLowerCase() === named)
  const same = (value: number) => Math.abs(value - quantity) < 1e-9
  return { untouched: same(held(branches)) || (own.length > 0 && same(held(own))), single: branches.filter((branch) => Number(branch?.quantity) > 0).length <= 1 }
}

export function importCostSource(row: Record<string, unknown>, fields: readonly string[]): unknown {
  const field = fields.find(key => Object.hasOwn(row, key))
  return field === undefined ? undefined : row[field]
}
