// Received dates of every product that name no supplier, for the Conflicts page (owner, 1 Jan 2027): dates with pieces
// left first, then those with none; in each, newest first and the ones that never had a date last. A page walks
// idx_product_batches_supplier_received (migration 0325) on from where the last one stopped. Dates no longer in use are
// left out, as are those that name a supplier in words only.
import type { getDb } from './db'

export interface NoSupplierDate {
  id: number
  product_id: number
  product_name: string | null
  barcode: string | null
  received_at: string | null
  lot_code: string | null
  batch_number: number | null
  quantity: number
}

export const NO_SUPPLIER_PAGE_SIZE = 30
/** The most dates of one product handed to the window that assigns a supplier. */
const PRODUCT_LIMIT = 200

const columns = `b.id, b.variant_product_id AS product_id, p.name AS product_name, p.barcode, b.received_at, b.lot_code, b.batch_number,
  (SELECT COALESCE(SUM(s.quantity), 0) FROM branch_batch_stock s WHERE s.batch_id = b.id) AS quantity`
const noSupplier = `b.supplier_id IS NULL AND b.is_active = 1 AND +p.is_active = 1 AND trim(COALESCE(b.supplier_name, '')) = ''`
const from = `FROM product_batches b INDEXED BY idx_product_batches_supplier_received CROSS JOIN products p ON p.id = b.variant_product_id`
const piecesLeft = `EXISTS (SELECT 1 FROM branch_batch_stock h WHERE h.batch_id = b.id AND h.quantity > 0)`

/** The list's four parts, in the order they are read. */
const PARTS = [{ left: true, dated: true }, { left: true, dated: false }, { left: false, dated: true }, { left: false, dated: false }]

/** 'part~received_at~id' of the last row shown; the date is empty among the rows that have none. */
export function parseNoSupplierCursor(value: unknown): { part: number; received: string | null; id: number } | null {
  const match = /^([0-3])~([0-9T:.\- Z]{0,40})~(\d{1,15})$/.exec(String(value ?? ''))
  return match ? { part: Number(match[1]), received: match[2] || null, id: Number(match[3]) } : null
}

export async function listNoSupplierDates(db: ReturnType<typeof getDb>, input: { after?: unknown } = {}): Promise<{ items: NoSupplierDate[]; next: string | null }> {
  const after = parseNoSupplierCursor(input.after)
  const want = NO_SUPPLIER_PAGE_SIZE + 1
  const rows: { row: NoSupplierDate; part: number }[] = []
  for (let part = after?.part ?? 0; part < PARTS.length && rows.length < want; part++) {
    const { left, dated } = PARTS[part]
    const on = after?.part === part ? after : null
    const past = !on ? '' : dated ? 'AND (b.received_at, b.id) < (@received, @afterId)' : 'AND b.id < @afterId'
    const found = await db.prepare(`SELECT ${columns} ${from}
      WHERE b.received_at IS ${dated ? 'NOT NULL' : 'NULL'} ${past} AND ${noSupplier} AND ${left ? '' : 'NOT '}${piecesLeft}
      ORDER BY ${dated ? 'b.received_at DESC, ' : ''}b.id DESC LIMIT @limit`)
      .all<NoSupplierDate>({ limit: want - rows.length, ...(on ? { afterId: on.id, ...(dated ? { received: on.received } : {}) } : {}) })
    rows.push(...found.map((row) => ({ row, part })))
  }
  const shown = rows.slice(0, NO_SUPPLIER_PAGE_SIZE)
  const last = shown[shown.length - 1]
  return {
    items: shown.map((entry) => entry.row),
    next: rows.length > NO_SUPPLIER_PAGE_SIZE && last ? `${last.part}~${last.row.received_at ?? ''}~${last.row.id}` : null,
  }
}

/** One product's dates without a supplier: what the assign window ticks. */
export async function listProductNoSupplierDates(db: ReturnType<typeof getDb>, productId: number): Promise<NoSupplierDate[]> {
  return await db.prepare(`SELECT ${columns} FROM product_batches b JOIN products p ON p.id = b.variant_product_id
    WHERE b.variant_product_id = @productId AND ${noSupplier} ORDER BY b.received_at DESC, b.id DESC LIMIT ${PRODUCT_LIMIT}`)
    .all<NoSupplierDate>({ productId })
}
