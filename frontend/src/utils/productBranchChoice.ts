// The branch choice of one product, shared by the windows open on it (Received dates, Stock records, Sales, Suppliers).
// It lasts while one of them is mounted, so it starts with all branches again the next time the product is opened.
// An empty list means all branches.
import { useCallback, useEffect, useSyncExternalStore } from 'react'

const NONE: number[] = []
const choices = new Map<number, number[]>()
const holders = new Map<number, number>()
const listeners = new Set<() => void>()

/** The chosen ids among the branches that exist; every one of them (or none) is "all". */
export function branchPickIds(chosen: readonly number[], options: readonly number[]): number[] {
  const kept = options.filter((id) => chosen.includes(id))
  return kept.length === 0 || kept.length === options.length ? [] : kept
}

export function toggleBranchPick(chosen: readonly number[], id: number, options: readonly number[]): number[] {
  return branchPickIds(chosen.includes(id) ? chosen.filter((entry) => entry !== id) : [...chosen, id], options)
}

export function setProductBranchChoice(productId: number, ids: number[]): void {
  choices.set(productId, ids)
  for (const listener of [...listeners]) listener()
}

export function holdProductBranchChoice(productId: number): () => void {
  holders.set(productId, (holders.get(productId) || 0) + 1)
  return () => {
    const left = (holders.get(productId) || 1) - 1
    if (left > 0) holders.set(productId, left)
    else { holders.delete(productId); choices.delete(productId) }
  }
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useProductBranchChoice(productId: number): [number[], (ids: number[]) => void] {
  const read = () => choices.get(productId) || NONE
  const value = useSyncExternalStore(subscribe, read, read)
  useEffect(() => holdProductBranchChoice(productId), [productId])
  const set = useCallback((ids: number[]) => setProductBranchChoice(productId, ids), [productId])
  return [value, set]
}
