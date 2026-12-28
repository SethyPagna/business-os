import type { D1Compat } from './db'
// Owner, 19 Oct 2026: the Employee default edits every product detail EXCEPT prices and the supplier.
// `products:supplier` is a narrowing switch like `products:price`: ABSENT means no opinion (every
// existing role keeps working), only an explicit false refuses. It governs changing the supplier text
// of an EXISTING product (PUT /api/products/:id), attributing a product's lots to a supplier
// (POST /api/products/:id/suppliers/backfill) and approving a queued supplier change
// (lib/reviewApprovalPermission.ts). Setting a supplier on a NEW product follows the add action, the
// same policy as the initial selling price.
//
// The product editor posts the WHOLE row on every save, so only a supplier that differs from the stored
// one is a change; trim and letter case do not make a different supplier.
export const PRODUCT_SUPPLIER_REFUSAL = {
  error: 'You do not have permission to change the product supplier',
  code: 'product_supplier_edit_required',
} as const

const supplierKey = (value: unknown): string => String(value ?? '').trim().toLowerCase()

/** True when `body` carries a supplier that names a different supplier than the stored one. */
export function productSupplierChanged(stored: unknown, body: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(body, 'supplier')) return false
  return supplierKey(stored) !== supplierKey(body.supplier)
}

/**
 * True when relabelling or merging supplier contacts would rewrite a product's supplier: a product whose supplier
 * text is one of `names`, or a lot attributed (by id) to one of `supplierIds`. A supplier no product or lot uses is
 * pure contact housekeeping and needs no products:supplier.
 */
export async function supplierContactChangeReachesProducts(
  db: D1Compat,
  input: { names: string[]; supplierIds?: number[] },
): Promise<boolean> {
  const names = [...new Set(input.names.map(supplierKey).filter(Boolean))]
  if (names.length) {
    const hit = await db.prepare(
      "SELECT 1 AS hit FROM products WHERE lower(trim(COALESCE(supplier, ''))) IN (SELECT value FROM json_each(@names)) LIMIT 1",
    ).get<{ hit: number }>({ names: JSON.stringify(names) })
    if (hit) return true
  }
  const ids = [...new Set((input.supplierIds ?? []).filter((id) => Number.isSafeInteger(id) && id > 0))]
  if (!ids.length) return false
  const lot = await db.prepare(
    'SELECT 1 AS hit FROM product_batches WHERE supplier_id IN (SELECT value FROM json_each(@ids)) LIMIT 1',
  ).get<{ hit: number }>({ ids: JSON.stringify(ids) })
  return Boolean(lot)
}

/** True when `body` names a supplier (id or name) that differs from the lot's stored one; an absent field is no change. */
export function lotSupplierChanged(stored: { supplier_id: number | null; supplier_name: string | null }, body: Record<string, unknown>): boolean {
  const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key)
  if (has('supplier_name') && supplierKey(stored.supplier_name) !== supplierKey(body.supplier_name)) return true
  if (has('supplier_id')) {
    const next = Number(body.supplier_id)
    const nextId = Number.isFinite(next) && next > 0 ? next : null
    if ((stored.supplier_id ?? null) !== nextId) return true
  }
  return false
}

// A received date (alias b) that @supplierId may take: its id is no supplier's any more, or it has no id and its name is not another supplier's, whose
// purchases the reports already count it in. Several suppliers of one name count as the first of them, as in STOCK_IN_REPORT_SOURCE. The names are read once, not once per date.
export const COUNTS_FOR_NO_OTHER_SQL = `CASE WHEN b.supplier_id IS NOT NULL THEN NOT EXISTS (SELECT 1 FROM suppliers s WHERE s.id = b.supplier_id)
  ELSE lower(trim(COALESCE(b.supplier_name, ''))) NOT IN (SELECT lower(trim(s.name)) FROM suppliers s WHERE trim(COALESCE(s.name, '')) <> ''
    GROUP BY 1 HAVING MIN(s.id) <> @supplierId) END`

/** A received date as it was read before the write. */
export interface SupplierDate { id: number; variant_product_id: number; supplier_id: number | null; supplier_name: string | null }

export const SUPPLIER_DATES_REFUSALS = {
  supplier_gone: [{ error: 'Supplier not found' }, 404],
  date_gone: [{ error: 'Some received dates are no longer in use. Nothing was saved.', code: 'received_date_gone' }, 409],
  date_taken: [{ error: 'Some received dates already have a supplier. Reload the list.', code: 'supplier_already_set' }, 409],
} as const

/**
 * Puts one supplier on all of these received dates, with the Undo snapshot, its history line and the audit row, or on none of them. The first
 * statement stops the batch when a date or the supplier is no longer as it was read. The database helper repeats a batch whose answer was lost,
 * and that repeat meets the result of the first: so after a stop the dates are read again, and when all of them have this supplier they are saved.
 */
export async function writeSupplierOnDates(db: D1Compat, input: {
  supplier: { id: number; name: string }; dates: SupplierDate[]; scope: 'global' | 'products'
  by: { id: number | null; name: string | null }; audit: { sql: string; params: Record<string, unknown> }
}): Promise<{ saved: true; historyId: number | null } | { saved: false; reason: keyof typeof SUPPLIER_DATES_REFUSALS }> {
  const { supplier, dates, scope, by } = input
  const ids = JSON.stringify(dates.map((date) => Number(date.id)))
  const lots = dates.map((date) => ({ id: Number(date.id), prevSupplierId: date.supplier_id == null ? null : Number(date.supplier_id), prevSupplierName: date.supplier_name ?? null }))
  const productIds = [...new Set(dates.map((date) => Number(date.variant_product_id)))]
  const oneProduct = productIds.length === 1 ? productIds[0] : null
  const noun = lots.length === 1 ? 'lot' : 'lots'
  try {
    const results = await db.batch([
      {
        sql: `SELECT CASE WHEN (SELECT COUNT(*) FROM json_each(@dates) l JOIN product_batches b ON b.id = json_extract(l.value, '$.id')
            WHERE b.is_active = 1 AND b.variant_product_id = json_extract(l.value, '$.variant_product_id') AND b.supplier_id IS json_extract(l.value, '$.supplier_id')
              AND b.supplier_name IS json_extract(l.value, '$.supplier_name') AND ${COUNTS_FOR_NO_OTHER_SQL}) = json_array_length(@dates)
          AND EXISTS (SELECT 1 FROM suppliers WHERE id = @supplierId)
          THEN 1 ELSE json_extract('[1]', '$[supplier_attribute_lot_changed]') END AS supplier_attribute_guard`,
        params: { dates: JSON.stringify(dates.map(({ id, variant_product_id, supplier_id, supplier_name }) => ({ id, variant_product_id, supplier_id, supplier_name }))), supplierId: supplier.id },
      },
      {
        sql: `UPDATE product_batches SET supplier_id = @supplierId, supplier_name = @name, updated_at = CURRENT_TIMESTAMP
          WHERE id IN (SELECT value FROM json_each(@ids))`,
        params: { supplierId: supplier.id, name: supplier.name, ids },
      },
      // The applier restores by received date and only writes productId into its audit row, so it is null when there are several.
      {
        sql: `INSERT INTO undo_snapshots (kind, status, payload_json, created_by_id, created_by_name)
          VALUES ('supplier.backfill', 'applied', @payload, @byId, @byName)`,
        params: { payload: JSON.stringify({ productId: oneProduct, productIds, supplierId: supplier.id, supplierName: supplier.name, lots }), byId: by.id, byName: by.name },
      },
      // The scope is the history bar of the page where this is done; entity 'product' keeps the products gate.
      {
        sql: `INSERT INTO action_history (scope, entity, entity_id, label, undo_label, redo_label, reversible, status, undo_payload, redo_payload, created_by_id, created_by_name)
          VALUES (@scope, 'product', @entityId, @label, @undoLabel, @redoLabel, 1, 'undoable',
            json_object('applier', 'supplier.backfill', 'snapshot_id', last_insert_rowid()), json_object('applier', 'supplier.backfill', 'snapshot_id', last_insert_rowid()), @byId, @byName)`,
        params: {
          scope, entityId: oneProduct == null ? null : String(oneProduct), label: `Attributed ${lots.length} ${noun} to "${supplier.name}"`,
          undoLabel: `Undo supplier attribution of ${lots.length} ${noun}`, redoLabel: `Redo supplier attribution of ${lots.length} ${noun}`, byId: by.id, byName: by.name,
        },
      },
      input.audit,
    ]) as unknown as Array<{ meta?: { last_row_id?: number }; lastInsertRowid?: number }>
    return { saved: true, historyId: Number(results[3]?.meta?.last_row_id ?? results[3]?.lastInsertRowid ?? 0) || null }
  } catch (error) {
    if (!/JSON path error|supplier_attribute_lot_changed/i.test(String((error as Error)?.message ?? error))) throw error
  }
  const now = await db.prepare(`SELECT (SELECT COUNT(*) FROM suppliers WHERE id = @supplierId) AS supplier, COUNT(*) AS in_use, COALESCE(SUM(b.supplier_id = @supplierId), 0) AS own
    FROM product_batches b WHERE b.is_active = 1 AND b.id IN (SELECT value FROM json_each(@ids))`).get<{ supplier: number; in_use: number; own: number }>({ supplierId: supplier.id, ids })
  if (!Number(now?.supplier)) return { saved: false, reason: 'supplier_gone' }
  if (Number(now?.in_use) !== dates.length) return { saved: false, reason: 'date_gone' }
  return Number(now?.own) === dates.length ? { saved: true, historyId: null } : { saved: false, reason: 'date_taken' }
}
