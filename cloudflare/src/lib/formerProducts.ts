import type { D1Compat } from './db'
import { identityBarcodeClassKey, normalizeProductGroupName } from './productDetailRule'
import { normalizeBarcodeKey, normalizedBarcodeSql } from './searchMatch'

/** A product that was merged into another one: what it was called, and the product it is part of today. */
export interface FormerProduct { id: number; name: string; barcode: string | null; now: number }

type Named = { name?: unknown; barcode?: unknown }

/** The same name and the same barcode, or no real barcode on both sides. A row with a real barcode the old product never had is another article. */
export const isSameArticle = (row: Named, product: Named): boolean => identityBarcodeClassKey(row.barcode) === identityBarcodeClassKey(product.barcode)
  && (normalizeProductGroupName(row.name) ? normalizeProductGroupName(row.name) === normalizeProductGroupName(product.name) : Boolean(identityBarcodeClassKey(row.barcode)))

// The last word on a product that is gone: merged into which one, or removed (lib/removedProducts.ts mergedAwaySql).
const KEEPER_SQL = `(SELECT CASE WHEN a.action='merge_duplicate' AND json_valid(a.details) THEN COALESCE(json_extract(a.details,'$.mergedIntoProductId'),json_extract(a.details,'$.keeper_id')) END
  FROM audit_logs a WHERE a.entity='product' AND a.entity_id=CAST(p.id AS TEXT) AND a.action IN ('merge_duplicate','delete','zero_quantity_delete','product_removal_undo','product_removal_redo') ORDER BY a.id DESC LIMIT 1)`

/** The products these rows name that were merged into another one since, each with the product it ended in. */
export async function readFormerProducts(db: D1Compat, rows: readonly Named[]): Promise<FormerProduct[]> {
  const unique = (values: string[]) => JSON.stringify([...new Set(values.filter(Boolean))])
  // products.name_key is lower(trim(name)) of SQLite, which folds A to Z only.
  const names = unique(rows.map((row) => String(row.name ?? '').trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase())))
  const barcodes = unique(rows.map((row) => normalizeBarcodeKey(row.barcode)))
  const gone = new Map<number, { id: number; name: string; barcode: string | null; keeper: number | null }>()
  const read = async (ids: string, params: Record<string, string>) => {
    const found = await db.prepare(`SELECT p.id, p.name, p.barcode, ${KEEPER_SQL} AS keeper FROM products p WHERE p.id IN (${ids}) AND +p.is_active IS NOT 1`)
      .all<{ id: number; name: string; barcode: string | null; keeper: number | null }>(params)
    for (const product of found) gone.set(Number(product.id), product)
    return found
  }
  const named = await read(`SELECT id FROM products WHERE name_key IN (SELECT value FROM json_each(@names))
    UNION SELECT id FROM products WHERE ${normalizedBarcodeSql('barcode')} IN (SELECT value FROM json_each(@barcodes))`, { names, barcodes })
  // The kept product may have been merged on: follow it until it is one that is still there.
  for (let asked = named; asked.length;) {
    const keepers = asked.flatMap(({ keeper }) => (keeper && !gone.has(Number(keeper)) ? [Number(keeper)] : []))
    asked = keepers.length ? await read('SELECT value FROM json_each(@keepers)', { keepers: JSON.stringify(keepers) }) : []
  }
  return named.flatMap(({ id, name, barcode, keeper }) => {
    let now = keeper
    for (const seen = new Set<number>(); now && gone.has(Number(now)) && !seen.has(Number(now));) { seen.add(Number(now)); now = gone.get(Number(now))!.keeper }
    return now && !gone.has(Number(now)) ? [{ id: Number(id), name, barcode, now: Number(now) }] : []
  })
}
