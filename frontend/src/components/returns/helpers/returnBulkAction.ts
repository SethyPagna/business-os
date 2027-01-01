export const RETURN_BULK_LIMIT = 25

export type ReturnBulkField = 'status' | 'return_type' | 'supplier_settlement'

export interface ReturnBulkRow {
  id: number | string
  return_scope?: string | null
  status?: string | null
  return_type?: string | null
  supplier_settlement?: string | null
  updated_at?: string | null
  /** The replacement sale a one-step exchange opened (Returns list rows carry it). */
  replacement_sale_id?: number | string | null
  branch_id?: number | string | null
  /** How it was paid back (JSON); null when that was not asked yet. */
  refund_payments?: unknown
}

export interface ReturnBulkItem {
  id: number
  expected_status: string
  expected_method: string
  expected_updated_at: string | null
  /**
   * Cancelling a return that opened a replacement sale (6.0.958): the returns that take replacement units back, [] to keep the replacement.
   * Required by the Worker whenever replacement units are still with the customer (helpers/returnReplacementCancel.ts).
   */
  replacement?: { return_ids: number[]; /** Only on a dry run: the units about to be taken back, which the Worker judges the cancel as if already gone. */ planned?: Array<{ sale_item_id: number; quantity: number }> }
  /** Bringing a return back that now pays back another amount: how it is paid (409 return_refund_amount_changed asks for it). */
  refund_payments?: Array<{ method: string; amount_usd: number; amount_khr: number }>
}

export interface ReturnBulkPayload {
  client_request_id: string
  field: ReturnBulkField
  source: string
  target: string
  items: ReturnBulkItem[]
  /** A check that writes nothing: the Worker plans and sizes the cancel exactly as it would apply it, then answers without writing (6.0.964). */
  dry_run?: true
}

export interface ReturnBulkResult {
  operationId: string
  actionHistoryId?: number | null
  changedIds: number[]
  unchangedIds: number[]
  changedCount: number
  unchangedCount: number
}

export function normalizeReturnBulkValue(value: unknown, fallback: string): string {
  const normalized = String(value ?? '').trim().toLowerCase()
  return normalized || fallback
}

export function methodFieldForScope(scope: unknown): Exclude<ReturnBulkField, 'status'> {
  return String(scope || '').trim().toLowerCase() === 'supplier' ? 'supplier_settlement' : 'return_type'
}

export function methodValueForRow(row: ReturnBulkRow): string {
  return methodFieldForScope(row.return_scope) === 'supplier_settlement'
    ? normalizeReturnBulkValue(row.supplier_settlement, 'refund')
    : normalizeReturnBulkValue(row.return_type, 'manual')
}

export function buildReturnBulkItems(rows: ReturnBulkRow[]): ReturnBulkItem[] {
  return rows.map((row) => ({
    id: Number(row.id),
    expected_status: normalizeReturnBulkValue(row.status, 'completed'),
    expected_method: methodValueForRow(row),
    expected_updated_at: row.updated_at == null ? null : String(row.updated_at),
  }))
}

export function makeReturnBulkRequestId(): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  return `return-bulk-${uuid || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`
}

export function buildReturnBulkPayload(input: {
  rows: ReturnBulkRow[]
  field: ReturnBulkField
  source: string
  target: string
  clientRequestId?: string
}): ReturnBulkPayload {
  if (!input.rows.length || input.rows.length > RETURN_BULK_LIMIT) {
    throw new Error(`Select between 1 and ${RETURN_BULK_LIMIT} returns.`)
  }
  const rows = input.rows
  return {
    client_request_id: input.clientRequestId || makeReturnBulkRequestId(),
    field: input.field,
    source: normalizeReturnBulkValue(input.source, ''),
    target: normalizeReturnBulkValue(input.target, ''),
    items: buildReturnBulkItems(rows),
  }
}

export function countConditionalMatches(rows: ReturnBulkRow[], field: ReturnBulkField, source: string): number {
  const expected = normalizeReturnBulkValue(source, '')
  return rows.filter((row) => {
    if (field === 'status') return normalizeReturnBulkValue(row.status, 'completed') === expected
    if (field !== methodFieldForScope(row.return_scope)) return false
    return normalizeReturnBulkValue(row[field], field === 'supplier_settlement' ? 'refund' : 'manual') === expected
  }).length
}
