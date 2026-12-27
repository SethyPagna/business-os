import type { InventoryCheckProduct, InventoryCheckTranslator } from '../../types/inventoryChecks.ts'
import { seenIsNotNow } from './inventoryCheckRowSet.ts'

type MovedDraft = { selected: boolean; seen?: number | null; stockMoved?: unknown }

/** The stock changed after this count was typed: it is not acted on until the person says it is still right. */
export const stockMovedSinceTyped = (product: InventoryCheckProduct, draft: MovedDraft | undefined, checkKind?: string): boolean =>
  Boolean(draft?.stockMoved) || checkKind === 'moved' || (draft?.selected === true && seenIsNotNow(product, draft))

/** Said in the row and in the product's window: the stock of now, and the button that keeps the count. */
export default function InventoryCheckStockMoved({ product, onConfirm, t, className = '' }: { product: InventoryCheckProduct; onConfirm?: (product: InventoryCheckProduct) => void; t: InventoryCheckTranslator; className?: string }) {
  const tr = (key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }
  return <p data-check-stock-moved className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-relaxed text-amber-800 dark:text-amber-200 ${className}`}>
    <span>{tr('inventory_check_stock_now', 'Stock now {n}').replace('{n}', String(product.quantity))}</span>
    {onConfirm ? <button type="button" data-check-confirm-moved className="min-h-11 rounded-lg border border-amber-500 bg-transparent px-3 text-xs font-semibold text-amber-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 lg:min-h-9 dark:text-amber-200" onClick={() => onConfirm(product)}>{tr('inventory_check_count_is_right', 'Count is right')}</button> : null}
  </p>
}
