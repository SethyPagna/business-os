// The products a new one may already exist as, for the name and barcode typed so far (forms/ProductForm.tsx).
//
// A name is looked up in the product list on this device, which asks the server nothing. Only the products of exactly that name are then
// read live by their ids (price, barcode, still there), because the form says what saving will do from them. Without a list that can vouch
// for "nothing found", and for every barcode, the server is asked as before.

import { readConfirmedProductList } from '../../../api/productSearchIndex.ts'
import { normalizeProductName, type CreateMatchCandidate } from './productCreateMatch.ts'
import { productMatchQueries } from './productNameSuggestions.ts'

const MATCH_LIMIT = 10

type ProductReads = {
  searchProducts(params: Record<string, string | number>): Promise<unknown>
  getProductsByIds(ids: number[], params: Record<string, string>): Promise<unknown>
}

const itemsOf = (payload: unknown): CreateMatchCandidate[] => {
  const items = (payload as { items?: unknown } | null)?.items
  return Array.isArray(items) ? items as CreateMatchCandidate[] : []
}

async function productsNamedLike(name: string, reads: ProductReads): Promise<CreateMatchCandidate[]> {
  const typed = normalizeProductName(name)
  const list = await readConfirmedProductList(name, MATCH_LIMIT, (row) => normalizeProductName(row.name) === typed)
  if (!list) return itemsOf(await reads.searchProducts({ query: name, pageSize: MATCH_LIMIT, searchFallback: 'unready' }))
  const live = list.same.length ? itemsOf(await reads.getProductsByIds(list.same.map((row) => row.id), { include: '' })) : []
  const exact = new Set(list.same.map((row) => row.id))
  // The spelling that was typed first: the form names the group by its first product.
  const asTyped = (row: CreateMatchCandidate) => Number(row.name === name)
  live.sort((a, b) => asTyped(b) - asTyped(a))
  return [...live, ...list.best.filter((row) => !exact.has(row.id))]
}

export async function lookUpExistingProducts(name: string, barcode: string, reads: ProductReads): Promise<CreateMatchCandidate[]> {
  const found = new Map<string, CreateMatchCandidate>()
  for (const query of productMatchQueries(name, barcode)) {
    const rows = query === barcode ? itemsOf(await reads.searchProducts({ query, pageSize: MATCH_LIMIT })) : await productsNamedLike(query, reads)
    for (const row of rows) if (!found.has(String(row.id))) found.set(String(row.id), row)
  }
  return [...found.values()]
}
