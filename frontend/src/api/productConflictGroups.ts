// The Conflicts list, grouped on this device. The Worker needs about 200 ms to compare every product of a large shop; the page already holds every name
// and barcode for its search, so it groups them itself (utils/productConflictGroups.ts) and asks the Worker only for the rulings and for what the members show.
// The answer is the one GET /api/products/possible-duplicates gives. Null when the page cannot be sure of that; the caller then asks for that one.
import { apiFetch } from './http.ts'
import { readCurrentProductNames } from './productSearchIndex.ts'
import { serverNameKey } from '../utils/productGrouping.ts'
import { groupPossiblySameProducts } from '../utils/productConflictGroups.ts'
import type { ProductConflictCluster, ProductConflictProduct } from '../utils/selectedConflictMerge.ts'

const MEMBERS_PER_REQUEST = 300

export async function readConflictGroups(signal?: AbortSignal): Promise<{ success: true; clusters: ProductConflictCluster[] } | null> {
  const ask = (query: string) => apiFetch('GET', `/api/products/possible-duplicates?${query}`, undefined, undefined, signal ? { signal } : undefined)
  // Twice: a product that changes between the names and the figures makes the first try useless, not the second.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const names = await readCurrentProductNames()
    if (!names) return null
    const { rulings } = await ask('rulings=1') as { rulings?: Array<[string, string]> }
    if (!Array.isArray(rulings)) return null
    const clusters = groupPossiblySameProducts(names.map((row) => ({
      ...row, name_key: serverNameKey(row.name), cost_price_usd: null, cost_price_khr: null, selling_price_usd: null, stock_quantity: null, image_path: null,
    })), rulings)
    const ids = [...new Set(clusters.flatMap((cluster) => cluster.products.map((member) => member.id)))]
    const live = new Map<number, ProductConflictProduct>()
    const portions = Array.from({ length: Math.ceil(ids.length / MEMBERS_PER_REQUEST) }, (_, i) => ids.slice(i * MEMBERS_PER_REQUEST, (i + 1) * MEMBERS_PER_REQUEST))
    const answers = await Promise.all(portions.map((portion) => ask(`members=${portion.join(',')}`) as Promise<{ members?: ProductConflictProduct[] }>))
    for (const member of answers.flatMap(({ members }) => members ?? [])) live.set(Number(member.id), member)
    const current = (member: ProductConflictProduct) => {
      const row = live.get(member.id)
      return row !== undefined && String(row.name ?? '') === member.name && String(row.barcode ?? '') === member.barcode
    }
    if (clusters.every((cluster) => cluster.products.every(current))) {
      return { success: true, clusters: clusters.map((cluster) => ({ ...cluster, products: cluster.products.map((member) => live.get(member.id)!) })) }
    }
  }
  return null
}
