import { useLayoutEffect, useSyncExternalStore, type RefObject } from 'react'
import { salesFolds, type FoldInput } from './config/inventoryCheckSalesFold.ts'

// The rows measure their list; the pinned column header reads the same answer, so the two can never disagree by a scrollbar's width.
let folded = false
const listeners = new Set<() => void>()
const publish = (next: boolean) => { if (next !== folded) { folded = next; listeners.forEach(listener => listener()) } }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** For the rows: measure the list and publish whether the sales cells fold under the name. Returns the answer. */
export function useMeasureSalesFold(ref: RefObject<HTMLElement | null>, input: FoldInput): boolean {
  const key = `${input.fields.join()}|${input.sales.join()}|${input.picks}|${input.lastShown}|${input.slot}`
  useLayoutEffect(() => {
    const element = ref.current
    if (!element || input.sales.length === 0) { publish(false); return }
    const measure = () => publish(salesFolds({ ...input, widthPx: element.offsetWidth, remPx: parseFloat(getComputedStyle(document.documentElement).fontSize) || 16, sheetWidth: window.matchMedia('(min-width: 1024px)').matches }))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => { observer.disconnect(); publish(false) }
  }, [ref, key])
  return useSyncExternalStore(subscribe, () => folded, () => false)
}

/** For the column header: the rows' answer. */
export function useSalesFolded(): boolean {
  return useSyncExternalStore(subscribe, () => folded, () => false)
}
