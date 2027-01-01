// Add Product live identity guidance.
//
// Product grouping is intentionally VIRTUAL and name-based:
//   - every database row is an ordinary product row
//   - rows with the same normalized name are wrapped under one group title
//   - there is no stored parent product, parent_id, or is_group requirement
//
// Identity guidance while creating -- deliberately THE SAME question the
// server's findSameProductIdentityProduct / pickSameIdentityRow asks, so the
// form can never promise a row the POST then refuses with a 409:
//   same name + same barcode      -> exact twin; create blocked
//   same name + different barcode -> another row in that name group
//   different name + same barcode -> legal separate product; flag for review
//
// Cost is NOT part of the question (the Sep-4 ruling: only a different barcode
// mints a child row; two costs for one article are averaged by the merge), and
// the barcode is compared through barcodeIdentityMatches (Sep 15 2026: real
// barcodes fold past leading zeros -- '0880123' and '880123' are one identity
// -- AND a broken/empty/word barcode on either side is a wildcard, never a
// second identity on its own) exactly as every other comparison site does.
// The stored barcode is never rewritten -- only the comparison folds.
//
// The TYPED barcode first goes through foldNativeDigits (Khmer digits ០-៩ to 0-9, nothing else: no trim, no
// case change, no leading-zero strip), because the server folds exactly that on every typed barcode save. A
// barcode typed on the Khmer keyboard layout is therefore previewed as the product it will really match.
// Names are never folded: a Khmer-numbered name is a different name from its ASCII twin.

import { identityBarcodeKey, barcodeIdentityMatches, isRealBarcode, rankBarcodeIdentityWinner } from '../../../utils/productDetailRule.ts'
import { foldNativeDigits } from '../../../utils/searchMatch.ts'

export interface CreateMatchCandidate {
  id: number | string
  name?: string
  barcode?: string | null
  // Not part of identity. Carried because the same rows are offered as Name
  // suggestions (helpers/productNameSuggestions.ts), where the second line
  // has to say WHICH "Serum" this is.
  brand?: string | null
  selling_price_usd?: unknown
  // accepted and DELIBERATELY IGNORED: cost is not product identity
  cost_price_usd?: unknown
  cost_price_khr?: unknown
}

export type CreateMatchKind =
  | 'exact_twin'
  | 'name_match'
  | 'barcode_match'
  | null

export interface CreateMatchVerdict {
  kind: CreateMatchKind
  primary: CreateMatchCandidate | null
  groupRows: CreateMatchCandidate[]
  canonicalName: string
  priceMatches: boolean
  beforeAfter: { group: string; asNew: string }
  // Only a DIFFERENT-NAME barcode match has a meaningful separate choice.
  // A same-name row is automatically grouped by name, so presenting
  // "separate" there would promise behavior the UI cannot produce.
  allowProceedAsNew: boolean
}

/** A name as this check compares it. */
export const normalizeProductName = (value: unknown) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
const norm = normalizeProductName
const normBarcode = (value: unknown) => String(value ?? '').trim()

export function classifyCreateMatches(
  // cost_price_* are accepted and DELIBERATELY IGNORED -- see the rule above
  typed: { name?: unknown; barcode?: unknown; selling_price_usd?: unknown; cost_price_usd?: unknown; cost_price_khr?: unknown },
  candidates: readonly CreateMatchCandidate[],
): CreateMatchVerdict {
  const typedName = norm(typed.name)
  // what the server will see once it has folded the typed digits
  const typedBarcodeValue = foldNativeDigits(typed.barcode)
  const typedBarcode = normBarcode(typedBarcodeValue)
  // the identity key -- what every comparison site, client and server, uses
  const typedBarcodeKey = identityBarcodeKey(typedBarcodeValue)
  const typedPrice = Number(typed.selling_price_usd) || 0

  const none: CreateMatchVerdict = {
    kind: null,
    primary: null,
    groupRows: [],
    canonicalName: '',
    priceMatches: false,
    beforeAfter: { group: '', asNew: '' },
    allowProceedAsNew: true,
  }
  if (!typedName && !typedBarcode) return none

  const nameRows = typedName ? candidates.filter((row) => norm(row.name) === typedName) : []
  // Cross-NAME barcode collision is only meaningful evidence with a REAL
  // barcode on both sides -- a broken/empty typed value is a wildcard
  // WITHIN a name group, never a signal that an unrelated-name row is the
  // same product.
  const barcodeRows = typedBarcode && isRealBarcode(typedBarcodeValue)
    ? candidates.filter((row) => identityBarcodeKey(row.barcode) === typedBarcodeKey)
    : []
  // When the typed barcode is broken/empty AND the name group already holds
  // 2+ DISTINCT real barcodes, barcodeIdentityMatches wildcards true against
  // every one of them (not transitive -- see productDetailRule) so a naive
  // .find() would arbitrarily pick whichever row happens to come first. Use
  // the same ranked-winner rule clusterRowsByBarcodeIdentity/
  // pickSameIdentityRow apply server-side: attach to the real-barcode row
  // with the most stock, then lowest id (falls back to id alone here -- this
  // candidate shape carries no stock).
  const realNameRows = nameRows.filter((row) => isRealBarcode(row.barcode))
  const twin = isRealBarcode(typedBarcodeValue)
    ? nameRows.find((row) => barcodeIdentityMatches(row.barcode, typedBarcodeValue)) || null
    : (nameRows.length ? rankBarcodeIdentityWinner(realNameRows.length ? realNameRows : nameRows) : null)

  if (twin) {
    const canonical = String(nameRows[0]?.name || twin.name || '').trim()
    return {
      kind: 'exact_twin',
      primary: twin,
      groupRows: nameRows,
      canonicalName: canonical,
      priceMatches: false,
      beforeAfter: {
        group: `${canonical} (${nameRows.length}) → no new row; this name + barcode already exists`,
        asNew: '',
      },
      allowProceedAsNew: false,
    }
  }

  if (nameRows.length) {
    const canonical = String(nameRows[0]?.name || '').trim()
    const priceMatches = typedPrice > 0 && nameRows.some((row) => Math.abs((Number(row.selling_price_usd) || 0) - typedPrice) < 0.005)
    return {
      kind: 'name_match',
      primary: nameRows[0],
      groupRows: nameRows,
      canonicalName: canonical,
      priceMatches,
      beforeAfter: {
        group: `${canonical} (${nameRows.length} ${nameRows.length === 1 ? 'row' : 'rows'}) → ${canonical} (${nameRows.length + 1} rows under the same automatic group title)`,
        asNew: '',
      },
      // Same normalized name always wraps under the same group title.
      allowProceedAsNew: false,
    }
  }

  if (barcodeRows.length) {
    const match = barcodeRows[0]
    const matchName = String(match.name || '').trim()
    return {
      kind: 'barcode_match',
      primary: match,
      groupRows: [],
      canonicalName: matchName,
      priceMatches: false,
      beforeAfter: {
        group: `Use "${matchName}" → the new ordinary row wraps under that same-name group title`,
        asNew: `Keep your different name → a separate product row shares barcode ${normBarcode(match.barcode)}`,
      },
      allowProceedAsNew: true,
    }
  }

  return none
}
