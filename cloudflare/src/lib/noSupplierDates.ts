// Received dates of every product that name no supplier, for the Conflicts page (owner, 1 Jan 2027). A page walks
// idx_product_batches_supplier_received (migration 0325) on from where the last one stopped, newest first, so it reads
// about a page of rows however long the history is. Dates no longer in use are left out, as are those that name a
// supplier in words only.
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

/** 'received_at~id' of the last row shown; the date is empty among the rows that have none. */
export function parseNoSupplierCursor(value: unknown): { received: string | null; id: number } | null {
  const match = /^([0-9T:.\- Z]{0,40})~(\d{1,15})$/.exec(String(value ?? ''))
  return match ? { received: match[1] || null, id: Number(match[2]) } : null
}

export async function listNoSupplierDates(db: ReturnType<typeof getDb>, input: { after?: unknown } = {}): Promise<{ items: NoSupplierDate[]; next: string | null }> {
  const after = parseNoSupplierCursor(input.after)
  const want = NO_SUPPLIER_PAGE_SIZE + 1
  const rows: NoSupplierDate[] = []
  // Dates first, newest first; then the rows that never had a date.
  if (!after || after.received != null) {
    rows.push(...await db.prepare(`SELECT ${columns} ${from}
      WHERE b.received_at IS NOT NULL ${after ? 'AND (b.received_at, b.id) < (@received, @afterId)' : ''} AND ${noSupplier}
      ORDER BY b.received_at DESC, b.id DESC LIMIT @limit`)
      .all<NoSupplierDate>({ limit: want, ...(after ? { received: after.received, afterId: after.id } : {}) }))
  }
  if (rows.length < want) {
    const inUndated = after && after.received == null
    rows.push(...await db.prepare(`SELECT ${columns} ${from}
      WHERE b.received_at IS NULL ${inUndated ? 'AND b.id < @afterId' : ''} AND ${noSupplier}
      ORDER BY b.id DESC LIMIT @limit`)
      .all<NoSupplierDate>({ limit: want - rows.length, ...(inUndated ? { afterId: after.id } : {}) }))
  }
  const items = rows.slice(0, NO_SUPPLIER_PAGE_SIZE)
  const last = items[items.length - 1]
  return { items, next: rows.length > NO_SUPPLIER_PAGE_SIZE && last ? `${last.received_at ?? ''}~${last.id}` : null }
}

/** One product's dates without a supplier: what the assign window ticks. */
export async function listProductNoSupplierDates(db: ReturnType<typeof getDb>, productId: number): Promise<NoSupplierDate[]> {
  return await db.prepare(`SELECT ${columns} FROM product_batches b JOIN products p ON p.id = b.variant_product_id
    WHERE b.variant_product_id = @productId AND ${noSupplier} ORDER BY b.received_at DESC, b.id DESC LIMIT ${PRODUCT_LIMIT}`)
    .all<NoSupplierDate>({ productId })
}
