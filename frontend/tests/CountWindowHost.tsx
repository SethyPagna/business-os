import { useState } from 'react'
import InventoryCheckListRows, { type InventoryCheckListRowsProps } from '../src/components/inventory/InventoryCheckListRows.tsx'
import InventoryCheckDetail, { type InventoryCheckDetailCount } from '../src/components/inventory/InventoryCheckDetail.tsx'
import type { InventoryCheckId, InventoryCheckProduct } from '../src/types/inventoryChecks.ts'

/** The list and the one window of a product, joined as InventoryChecksPage joins them, for tests that count without a whole page around them. */
export default function CountWindowHost({ onSetCount, onLotCount, onClear, onClearLots, ...list }: InventoryCheckListRowsProps & Pick<InventoryCheckDetailCount, 'onLotCount' | 'onClear' | 'onClearLots'> & { onSetCount?: InventoryCheckDetailCount['onSet'] }) {
  const [opened, setOpened] = useState<InventoryCheckId | null>(null)
  const [advanceRequest, setAdvanceRequest] = useState<{ id: InventoryCheckId; token: number }>()
  const product = opened === null ? undefined : list.products.find(item => item.id === opened)
  const id = String(opened)
  return <>
    <InventoryCheckListRows {...list} onOpenCount={(item: InventoryCheckProduct) => setOpened(item.id)} advanceRequest={advanceRequest} />
    {product ? <InventoryCheckDetail product={product} fields={{ stock: list.canViewStock, received: false, price: false, cost: false, barcode: true, brand: true, category: true } as Parameters<typeof InventoryCheckDetail>[0]['fields']}
      fmtUSD={value => String(value)} fmtKHR={value => String(value)} t={list.t} onClose={() => setOpened(null)}
      count={{ draft: list.drafts[id], lotCounts: list.lotCounts === true, loadLots: list.loadLots, canViewCounts: list.canViewCounts, locked: list.locked === true, focus: true, refused: !!list.rowRefusals?.[id], needReason: list.needReason?.has(id),
        onCount: list.onCount, onCause: list.onCause, onConfirmMoved: list.onConfirmMoved, onLotCount, onClear, onClearLots, onSet: onSetCount, onAdvance: () => setAdvanceRequest(previous => ({ id: product.id, token: (previous?.token ?? 0) + 1 })) }} /> : null}
  </>
}
