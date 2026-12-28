import type { D1Compat } from './db'

export const PRODUCT_HAS_STOCK_CODE = 'product_has_stock'
export const PRODUCT_HAS_STOCK_MESSAGE = 'Products with stock cannot be removed. Stock can only be added to products that have not been removed.'

// A sale not yet paid or delivered can still be cancelled, which puts its units back, and units are never put on a removed
// product: such a product is not removed. Driven from the open sales (indexed by status), which are few.
export const PRODUCT_IN_OPEN_SALE_CODE = 'product_in_open_sale'
export const PRODUCT_IN_OPEN_SALE_MESSAGE = 'This product is on a sale that is not finished. Finish or cancel the sale first.'
export const OPEN_SALE_PRODUCTS_SQL = `SELECT si.product_id FROM sales s CROSS JOIN sale_items si ON si.sale_id=s.id
  WHERE s.sale_status IN ('awaiting_payment','awaiting_delivery')`

export async function openSaleProductIds(db: Pick<D1Compat, 'prepare'>, ids: readonly number[]): Promise<number[]> {
  const unique = validIds(ids)
  if (!unique.length) return []
  const rows = await db.prepare(`${OPEN_SALE_PRODUCTS_SQL} AND si.product_id IN (SELECT value FROM json_each(@productIds))`)
    .all<{ product_id: number }>({ productIds: JSON.stringify(unique) })
  return [...new Set(rows.map(row => Number(row.product_id)))]
}

// Migration 0151 keeps a product that a transfer names: it is not removed, and saying so beats the trigger's abort.
export const PRODUCT_WAS_TRANSFERRED_CODE = 'product_was_transferred'
export const PRODUCT_WAS_TRANSFERRED_MESSAGE = 'This product was moved between branches before, so it cannot be removed.'

export async function transferredProductIds(db: Pick<D1Compat, 'prepare'>, ids: readonly number[]): Promise<number[]> {
  const unique = validIds(ids)
  if (!unique.length) return []
  const rows = await db.prepare(`SELECT CAST(j.value AS INTEGER) AS id FROM json_each(@productIds) j
    WHERE EXISTS(SELECT 1 FROM transfer_operation_members m WHERE m.source_product_id=CAST(j.value AS INTEGER))
      OR EXISTS(SELECT 1 FROM transfer_operation_members m WHERE m.destination_product_id=CAST(j.value AS INTEGER))`)
    .all<{ id: number }>({ productIds: JSON.stringify(unique) })
  return rows.map(row => Number(row.id))
}

export class ProductStatusUnsupportedError extends Error {
  readonly code = 'product_status_unsupported'
  readonly status = 409
  constructor() {
    super('Products do not have an active or inactive status. Remove the Active column or field and try again.')
    this.name = 'ProductStatusUnsupportedError'
  }
}

export function assertProductStatusInput(body: Record<string, unknown>): void {
  if (body.is_active != null && ![1, true, '1'].includes(body.is_active as number | boolean | string)) {
    throw new ProductStatusUnsupportedError()
  }
}

export class ProductStockGuardError extends Error {
  code: string = PRODUCT_HAS_STOCK_CODE
  /** What a refusal names (lib/removedProducts.ts); the page puts it into its own sentence. */
  params?: Record<string, string>
  readonly status = 409
  constructor(readonly productIds: number[] = []) {
    super(PRODUCT_HAS_STOCK_MESSAGE)
    this.name = 'ProductStockGuardError'
  }
}

export function productStockGuardError(error: unknown): ProductStockGuardError | ProductStatusUnsupportedError | null {
  const seen = new Set<unknown>()
  let current = error
  while (current && !seen.has(current)) {
    if (current instanceof ProductStockGuardError || current instanceof ProductStatusUnsupportedError) return current
    seen.add(current)
    const message = current instanceof Error ? current.message : String(current)
    if (/\bproduct_has_stock\b/.test(message)) return new ProductStockGuardError()
    if (/\bproduct_status_unsupported\b/.test(message)) return new ProductStatusUnsupportedError()
    current = typeof current === 'object' && 'cause' in current ? current.cause : null
  }
  return null
}

export const productStockGuardAnswer = (error: ProductStockGuardError | ProductStatusUnsupportedError) => ({
  error: error.message, code: error.code, ...('params' in error && error.params ? { params: error.params } : {}),
})

export function productHasStockSql(alias = 'p'): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error('Invalid product SQL alias')
  return `(COALESCE(${alias}.stock_quantity,0)<>0
    OR EXISTS(SELECT 1 FROM branch_stock bs WHERE bs.product_id=${alias}.id AND bs.quantity<>0)
    OR EXISTS(SELECT 1 FROM product_batches pb JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id
      WHERE pb.variant_product_id=${alias}.id AND bbs.quantity<>0)
    OR EXISTS(SELECT 1 FROM damaged_stock_lots dl WHERE dl.product_id=${alias}.id AND dl.quantity_remaining<>0))`
}

/** "Removed" (is_active is not 1) for every storable value, each form a seek in the indexes that start with is_active. */
export const REMOVED_PRODUCT_SQL = '(p.is_active < 1 OR p.is_active > 1 OR p.is_active IS NULL)'

/** The removed products p that still hold stock: those of the list @removed (lib/removedStock.ts), or every removed product. Each has to be removed and hold stock now. */
export function removedWithStockSql(listed: boolean): string {
  return `${listed ? 'p.id IN (SELECT value FROM json_each(@removed)) AND +p.is_active IS NOT 1' : REMOVED_PRODUCT_SQL} AND ${productHasStockSql()}`
}

function validIds(ids: readonly number[]): number[] {
  if (ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('Invalid product IDs')
  return [...new Set(ids)]
}

export function stockVisibleProductSql(alias = 'p', indexedActive = true): string {
  return `(${indexedActive ? '' : '+'}${alias}.is_active = 1 OR ${productHasStockSql(alias)})`
}

// The legacy bit records catalog removal; ordinary products have no availability status.
export function catalogProductSql(alias = 'p', indexed = true): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error('Invalid product SQL alias')
  return `${indexed ? '' : '+'}${alias}.is_active = 1`
}

export async function stockedProductIds(db: Pick<D1Compat, 'prepare'>, ids: readonly number[]): Promise<number[]> {
  const unique = validIds(ids)
  if (!unique.length) return []
  const rows = await db.prepare(`SELECT p.id FROM products p
    WHERE p.id IN (SELECT value FROM json_each(@productIds)) AND ${productHasStockSql()} ORDER BY p.id`)
    .all<{ id: number }>({ productIds: JSON.stringify(unique) })
  return rows.map(row => Number(row.id))
}

export async function assertProductsHaveNoStock(db: Pick<D1Compat, 'prepare'>, ids: readonly number[]): Promise<void> {
  const blocked = await stockedProductIds(db, ids)
  if (blocked.length) throw new ProductStockGuardError(blocked)
}

export async function assertProductsActive(db: Pick<D1Compat, 'prepare'>, ids: readonly number[]): Promise<void> {
  const unique = validIds(ids)
  if (!unique.length) return
  const rows = await db.prepare(`SELECT p.id FROM products p
    WHERE p.id IN (SELECT value FROM json_each(@productIds)) AND p.is_active IS NOT 1 ORDER BY p.id`)
    .all<{ id: number }>({ productIds: JSON.stringify(unique) })
  if (rows.length) throw new ProductStockGuardError(rows.map(row => Number(row.id)))
}

export function productStockGuardStatement(ids: readonly number[], mode: 'empty' | 'active' = 'empty') {
  const predicate = mode === 'empty' ? productHasStockSql() : 'p.is_active IS NOT 1'
  return {
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM products p
      WHERE p.id IN (SELECT value FROM json_each(@productIds)) AND ${predicate})
      THEN json_extract('[]','$[product_has_stock]') ELSE 1 END`,
    params: { productIds: JSON.stringify(validIds(ids)) },
  }
}
