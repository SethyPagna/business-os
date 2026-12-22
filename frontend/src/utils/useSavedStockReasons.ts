import { useCallback, useEffect, useState } from 'react'
import { getInventoryReasons } from '../api/methods.ts'

// The saved-reason catalog (settings.inventory_saved_reasons, GET
// /api/inventory/reasons) as StockReasonField wants it: one type's chips,
// already shaped { id, label }.
//
// Every stock-write surface that offers the chips used to inline the same
// fetch + Array.isArray guard + type filter + map (FastStockInModal, and
// one more per surface as the reasons came back). This is that normalization
// once. The read goes through api/methods -> inventory:reasons:get, whose
// route() layer already caches the channel, so a second surface mounting
// does not mean a second network read.
//
// A failed read yields an empty list on purpose: the free-text box stays,
// so a missing catalog never blocks a stock write.
export type SavedStockReason = { id: string; label: string }

type CatalogEntry = { id?: unknown; type?: unknown; label?: unknown }

export function savedStockReasonOptions(result: unknown, type: string): SavedStockReason[] {
  const items = Array.isArray((result as { items?: unknown })?.items)
    ? (result as { items: CatalogEntry[] }).items
    : []
  return items.flatMap((item) => item?.type === type && typeof item.label === 'string' && item.label.trim()
    ? [{ id: String(item.id ?? item.label), label: item.label }]
    : [])
}

// enabled=false sends nothing: the Worker refuses this read for a user without Inventory view.
export function useSavedStockReasonCatalog(type = 'adjust', enabled = true): { reasons: SavedStockReason[]; reload: () => void } {
  const [reasons, setReasons] = useState<SavedStockReason[]>([])
  // Bumped by reload() after the reasons manager closes, so the options re-read.
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    if (!enabled) { setReasons([]); return undefined }
    let cancelled = false
    getInventoryReasons()
      .then((result) => { if (!cancelled) setReasons(savedStockReasonOptions(result, type)) })
      .catch(() => { if (!cancelled) setReasons([]) })
    return () => { cancelled = true }
  }, [type, generation, enabled])
  const reload = useCallback(() => setGeneration((current) => current + 1), [])
  return { reasons, reload }
}

export function useSavedStockReasons(type = 'adjust', enabled = true): SavedStockReason[] {
  return useSavedStockReasonCatalog(type, enabled).reasons
}
