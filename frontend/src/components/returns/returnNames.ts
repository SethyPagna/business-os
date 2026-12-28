// The stored codes of a return, named from the language packs: one place for the list, the detail window, the filter and the file.
type Names = Record<string, [string, string]>
type Translate = (key: string, fallback: string) => string

export const RETURN_TYPE_NAMES: Names = {
  restock: ['return_type_restock', 'Restock'],
  writeoff: ['return_type_writeoff', 'Write-off'],
  refund: ['return_type_refund', 'Refund Only'],
  manual: ['manual_return', 'Manual'],
}
export const SETTLEMENT_NAMES: Names = {
  refund: ['settlement_refund', 'Refund'],
  credit: ['settlement_credit', 'Store balance'],
  replacement: ['settlement_replacement', 'Replacement'],
  writeoff: ['settlement_writeoff', 'No Compensation'],
}
export const RETURN_STATE_NAMES: Names = {
  completed: ['completed', 'Completed'],
  cancelled: ['cancelled', 'Cancelled'],
}

/** A code that is not listed stays as stored. */
export function codeName(names: Names, code: string, tr: Translate): string {
  const found = names[code.trim().toLowerCase()]
  return found ? tr(found[0], found[1]) : code
}

export function returnTypeName(ret: { return_scope?: unknown; return_type?: unknown; supplier_settlement?: unknown } | null | undefined, tr: Translate): string {
  return ret?.return_scope === 'supplier'
    ? codeName(SETTLEMENT_NAMES, String(ret?.supplier_settlement || 'refund'), tr)
    : codeName(RETURN_TYPE_NAMES, String(ret?.return_type || 'manual'), tr)
}
