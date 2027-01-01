// Products -> Conflicts: which active products may be the same item. The page groups the names and barcodes it holds for the search; the Worker sends the
// figures of the members (api/productConflictGroups.ts). The body is the Worker's own (cloudflare/src/lib/productIdentity.ts findPossiblySameProductClusters,
// where each rule is explained): cloudflare/scripts/test-conflict-groups-parity-pure.cjs compares the two texts and their groups.
import { identityBarcodeKey, normalizeProductFuzzyName } from './productDetailRule.ts'
import type { ProductConflictCluster, ProductConflictProduct } from './selectedConflictMerge.ts'

type PossiblySameSeverity = ProductConflictCluster['severity']
type PossiblySameProductEntry = ProductConflictProduct
type PossiblySameProductCluster = ProductConflictCluster
export type ConflictGroupRow = PossiblySameProductEntry & { name_key: string | null }

const MIN_REAL_BARCODE_LENGTH = 4
const dismissKey = (type: string, value: string): string => `${type}${String.fromCharCode(1)}${value}`

/** `rows`: every active product that is not a group header, by id. `dismissals`: every "keep separate" ruling as [type, stored value]. */
export function groupPossiblySameProducts(rows: readonly ConflictGroupRow[], dismissals: ReadonlyArray<readonly [string, string]>): PossiblySameProductCluster[] {
  const dismissed = new Set(dismissals.map(([type, value]) => dismissKey(type, value)))

  const byBarcode = new Map<string, (PossiblySameProductEntry & { name_key: string | null })[]>()
  const byLeadingZeroKey = new Map<string, (PossiblySameProductEntry & { name_key: string | null })[]>()
  const byNameKey = new Map<string, (PossiblySameProductEntry & { name_key: string | null })[]>()
  const byFuzzyKey = new Map<string, (PossiblySameProductEntry & { name_key: string | null })[]>()
  for (const row of rows) {
    const folded = identityBarcodeKey(row.barcode)
    if (row.name_key && folded.length >= 3) {
      const zeroKey = dismissKey(row.name_key, folded)
      if (!byLeadingZeroKey.has(zeroKey)) byLeadingZeroKey.set(zeroKey, [])
      byLeadingZeroKey.get(zeroKey)!.push(row)
    }
    const barcode = String(row.barcode || '').trim()
    if (barcode.length >= MIN_REAL_BARCODE_LENGTH) {
      if (!byBarcode.has(barcode)) byBarcode.set(barcode, [])
      byBarcode.get(barcode)!.push(row)
    }
    if (row.name_key) {
      if (!byNameKey.has(row.name_key)) byNameKey.set(row.name_key, [])
      byNameKey.get(row.name_key)!.push(row)
    }
    const fuzzyKey = normalizeProductFuzzyName(row.name)
    if (fuzzyKey) {
      if (!byFuzzyKey.has(fuzzyKey)) byFuzzyKey.set(fuzzyKey, [])
      byFuzzyKey.get(fuzzyKey)!.push(row)
    }
  }

  const toEntry = (row: PossiblySameProductEntry): PossiblySameProductEntry => ({
    id: row.id, name: row.name, barcode: row.barcode,
    cost_price_usd: row.cost_price_usd, cost_price_khr: row.cost_price_khr,
    selling_price_usd: row.selling_price_usd,
    stock_quantity: row.stock_quantity, image_path: row.image_path,
  })

  const clusters: PossiblySameProductCluster[] = []
  const leadingZeroIds = new Set<number>()
  for (const group of byLeadingZeroKey.values()) {
    if (group.length < 2) continue
    const raws = new Set(group.map((row) => String(row.barcode || '').trim().toLowerCase()))
    if (raws.size < 2) continue
    for (const row of group) leadingZeroIds.add(row.id)
    const folded = identityBarcodeKey(group[0].barcode)
    if (dismissed.has(dismissKey('leadingzero', folded))) continue
    clusters.push({ type: 'leadingzero', value: folded, severity: 'leading_zero', products: group.map(toEntry) })
  }
  for (const [barcode, group] of byBarcode) {
    if (group.length < 2) continue
    if (dismissed.has(dismissKey('barcode', barcode))) continue
    clusters.push({ type: 'barcode', value: barcode, severity: 'same_barcode', products: group.map(toEntry) })
  }
  for (const [nameKey, group] of byNameKey) {
    if (group.length < 2) continue
    if (dismissed.has(dismissKey('name', nameKey))) continue
    const barcodes = new Set(group.map((row) => String(row.barcode || '').trim()))
    if (barcodes.size === 1 && [...barcodes][0].length >= MIN_REAL_BARCODE_LENGTH) continue
    if (group.every((row) => leadingZeroIds.has(row.id))
      && new Set(group.map((row) => identityBarcodeKey(row.barcode))).size === 1) continue
    clusters.push({ type: 'name', value: group[0].name || nameKey, severity: 'same_name', products: group.map(toEntry) })
  }
  for (const [fuzzyKey, group] of byFuzzyKey) {
    if (group.length < 2) continue
    if (dismissed.has(dismissKey('similar', fuzzyKey))) continue
    const nameKeys = new Set(group.map((row) => row.name_key || ''))
    if (nameKeys.size < 2) continue
    const barcodes = new Set(group.map((row) => String(row.barcode || '').trim()))
    if (barcodes.size === 1 && [...barcodes][0].length >= MIN_REAL_BARCODE_LENGTH) continue
    clusters.push({ type: 'similar', value: group[0].name || fuzzyKey, severity: 'similar_name', products: group.map(toEntry) })
  }
  const rank: Record<PossiblySameSeverity, number> = { leading_zero: 0, same_barcode: 1, same_name: 2, similar_name: 3 }
  return clusters.sort((a, b) => rank[a.severity] - rank[b.severity])
}
