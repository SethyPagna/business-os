import { useCallback, useEffect, useState } from 'react'
import { getInventoryReasons } from '../api/methods.ts'
import { readStockReasonMark, type StockReasonMark } from './stockKindNote.ts'

// The saved-reason catalog (settings.inventory_saved_reasons, GET
// /api/inventory/reasons), one type of it, already shaped { id, label }.
//
// Every stock-write surface that offers the chips used to inline the same
// fetch + Array.isArray guard + type filter + map (FastStockInModal, and
// one more per surface as the reasons came back). This is that normalization
// once. The read goes through api/methods -> inventory:reasons:get, whose
// route() layer already caches the channel, so a second surface mounting
// does not mean a second network read.
//
// A failed read yields an empty list on purpose: the free-text box of an Add
// stays. Where a reason must be chosen, `state` says that the read failed.
export type SavedStockReason = { id: string; label: string; countsAs?: StockReasonMark }

type CatalogEntry = { id?: unknown; type?: unknown; label?: unknown; counts_as?: unknown }

export function savedStockReasonOptions(result: unknown, type: string): SavedStockReason[] {
  const items = Array.isArray((result as { items?: unknown })?.items)
    ? (result as { items: CatalogEntry[] }).items
    : []
  return items.flatMap((item) => {
    if (item?.type !== type || typeof item.label !== 'string' || !item.label.trim()) return []
    const countsAs = readStockReasonMark(item.counts_as)
    return [{ id: String(item.id ?? item.label), label: item.label, ...(countsAs ? { countsAs } : {}) }]
  })
}

// enabled=false sends nothing: the Worker refuses this read for a user without Inventory view.
export function useSavedStockReasonCatalog(type = 'adjust', enabled = true): { reasons: SavedStockReason[]; state: 'loading' | 'ready' | 'failed'; reload: () => void } {
  const [reasons, setReasons] = useState<SavedStockReason[]>([])
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  // Bumped by reload() after the reasons manager closes, so the options re-read.
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    if (!enabled) { setReasons([]); return undefined }
    let cancelled = false
    getInventoryReasons()
      .then((result) => { if (!cancelled) { setReasons(savedStockReasonOptions(result, type)); setState('ready') } })
      .catch(() => { if (!cancelled) { setReasons([]); setState('failed') } })
    return () => { cancelled = true }
  }, [type, generation, enabled])
  const reload = useCallback(() => setGeneration((current) => current + 1), [])
  return { reasons, state, reload }
}

export function useSavedStockReasons(type = 'adjust', enabled = true): SavedStockReason[] {
  return useSavedStockReasonCatalog(type, enabled).reasons
}
