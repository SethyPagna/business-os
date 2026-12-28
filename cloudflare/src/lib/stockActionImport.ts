// Row parsing and catalog resolution for the unified §12 stock import.
// DB access stays outside this file: the queue engine passes only the
// targeted catalog/branch/stock rows needed for one bounded window.

import { dateToBatchCode, normalizeToIsoDate } from './batchCode'
import { parseImportCost, normalizeImportSellingPrice } from './importNumbers'
import { importQuantityRefusal, readImportQuantity } from './importQuantities'
import { indexCanonicalImportBranches, resolveImportBranchRequest, type CanonicalImportBranchRow, type ImportBranchRequestOptions } from './importBranchAuthority'
// The ONE fold. Imported from the rule module both packages carry verbatim, so
// this path cannot reach a different verdict from the create/edit guard, the
// Conflicts sweep, the merge tool or the client's own sheet review.
import { identityBarcodeKey, identityBarcodeClassKey, barcodeIdentityMatches } from './productDetailRule'
import { DatedCountSoldSinceError, type StockMovedOnDay } from './datedStockCountImport'
import { isSameArticle, type FormerProduct } from './formerProducts'
import { foldNativeDigits } from './searchMatch'
import {
  isKnownStockAction,
  resolveStockActions,
  type StockActionMode,
  type StockActionPlan,
  type StockActionRow,
} from './stockActionResolver'

export const UNIFIED_STOCK_COLUMNS = [
  'name', 'barcode', 'shop', 'warehouse', 'store', 'date', 'action',
  'selling_price', 'wholesale_price', 'cost_price', 'batch',
  // Optional (blank is fine, and files with only the original ten columns
  // still import): which supplier this row's stock was bought from. The
  // same product may carry different suppliers across batches — supplier
  // is stored on the BATCH the add creates (migration 0062).
  'supplier',
  // Optional (N14-D): the operator's explicit "these goods were free"
  // declaration. Without it, a $0.00 cost_price on an add row is refused --
  // the gate's free_goods_required message used to point the operator at a
  // control this sheet had no column for.
  'free_goods',
] as const

export interface UnifiedStockCatalogProduct {
  id: number
  name: string
  barcode?: string | null
  selling_price_usd?: number | null
  wholesale_price_usd?: number | null
  cost_price_usd?: number | null
  /** Active normalized lot/batch keys for the same-batch receipt exception. */
  batch_keys?: string[]
  /** What this product was before: the ones merged into it, and its own former name (then with its own id). */
  was?: FormerProduct[]
}

// The branch rows, active AND retired, with the identity columns (role,
// canonical_key, successor_branch_id): a sheet column names an IDENTITY (shop,
// warehouse, store), never a display name -- see importBranchAuthority.ts.
export type UnifiedStockBranch = CanonicalImportBranchRow

export interface UnifiedStockCurrent {
  productId: number
  branchId: number
  quantity: number
}

export interface UnifiedStockResolvedRow {
  rowNumber: number
  identifier: string
  productId: number | null
  productName: string
  /** The name in the sheet, when the product is called something else. */
  sheetName?: string
  /** The one product that has this barcode under another name, for a row that would make a new product. */
  barcodeOwner?: { id: number; name: string }
  barcode: string
  identityKey: string
  date: string
  action: string
  sellingPriceUsd: number | null
  wholesalePriceUsd: number | null
  /** The file's prices that are above the known product's: an add writes them, and only with the price right. */
  raisesPrice?: { selling?: number; wholesale?: number }
  costPriceUsd: number | null
  /**
   * The sheet's OWN cost_price cell. costPriceUsd above is the same value: a blank cell is an unknown cost (null),
   * never the catalog cost of the matched product, and a typed 0 stays 0. The receipt gate must see what the
   * operator actually typed on THIS row (sibling:F13 verifier round 2).
   */
  sheetCostPriceUsd: number | null
  batchLabel: string | null
  /** As-entered supplier for this row's batch; '' when the column is absent/blank. */
  supplier: string
  /** The sheet's optional free_goods column, parsed to a boolean (N14-D). */
  freeGoods: boolean
  branchRefs: Array<{ slot: 'shop' | 'warehouse' | 'store'; branchId: number; branchName: string; pending: boolean; value: number;
    /** The label the sheet addressed ("Shop") when its stock was routed to a successor branch. */
    addressedName?: string
    /** The retired branch that column addressed, and whether its landing still awaits the operator (CUTOVER-LR). */
    addressedBranchId?: number
    redirectPending?: boolean }>
  /** Preview lines for columns that landed on one branch ("Shop 5 + Warehouse 3 -> LC Store 8"). */
  branchNotes?: string[]
  /**
   * The same notes as a code and values, index for index with branchNotes, so the review screen can say them in the
   * UI language from the packs' stock_import_branch_routing key. branchNotes stays the English fallback.
   */
  branchNoteDetails?: Array<{ code: 'stock_import_branch_routing'; params: { columns: string; branch: string; total: number } }>
  plan: StockActionPlan | null
  conflicts: string[]
  errors: string[]
  /** Refused for what the row itself asks: the day's other sales go on without it. */
  refusedAlone?: true
  /** Branches of this row that are left out because another import wrote what it says (importRowsWritten.ts). */
  knownBranches?: number[]
}

function text(value: unknown): string {
  return String(value ?? '').trim()
}

function key(value: unknown): string {
  return text(value).toLowerCase().replace(/\s+/g, ' ')
}

/** The sheet's free_goods cell, read the way a spreadsheet checkbox column
 *  is actually typed -- '1'/'true'/'yes'/'y', case-insensitive; anything
 *  else (blank included) is "not declared free". */
function parseFreeGoodsFlag(value: unknown): boolean {
  const normalized = text(value).toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'y'
}

function optionalQuantity(value: unknown): { value: number | null; error: string | null } {
  const cell = readImportQuantity(value)
  return cell.kind === 'refused' ? { value: null, error: importQuantityRefusal(cell).message }
    : { value: cell.kind === 'number' ? cell.value : null, error: null }
}

function optionalMoney(value: unknown, field: string, selling = false): { value: number | null; error: string | null } {
  const money = parseImportCost(value)
  if (money === 'invalid') return { value: null, error: `Invalid ${field}` }
  return { value: money !== null && selling ? normalizeImportSellingPrice(value) : money, error: null }
}

/** Whether writing this row raises the price of a known product: only what is added carries its price along. */
export function stockSheetRaisesPrice(row: UnifiedStockResolvedRow | undefined): boolean {
  return Boolean(row?.raisesPrice && row.plan?.branchActions.some((step) => step.direction === 'add' && step.quantity > 0))
}

export function getUnifiedStockMode(policyJson: string | null | undefined): StockActionMode {
  try {
    const parsed = policyJson ? JSON.parse(policyJson) as { stock_action_mode?: unknown } : null
    return parsed?.stock_action_mode === 'reconcile' ? 'reconcile' : 'direct'
  } catch {
    return 'direct'
  }
}

// THE identity question, asked the way every other surface asks it (the Sep-4
// cost ruling and N15's fold): same collapsed name + same FOLDED barcode is the
// same product. Two things used to make this path disagree with the rest of the
// app, and each one minted exactly the rows the merge tool then has to clean up:
//
//   * the barcode was compared RAW, so a sheet written in the GTIN-14 form of a
//     code the catalog stores as EAN-13 (one extra leading zero) matched
//     nothing and the import CREATED the leading-zero twin itself;
//   * a different COST forked a new product. That is the pre-Sep-4 rule -- it
//     left products.ts and stockSession.ts when the owner ruled "only a
//     different barcode creates a new child row" -- so a restock at a new price
//     silently became a second product row.
//
// Cost is still read and carried onto the row (costPriceUsd below); it simply
// no longer decides identity.
function matchProduct(
  name: string,
  barcode: string,
  batchLabel: string,
  products: UnifiedStockCatalogProduct[],
): { product: UnifiedStockCatalogProduct | null; conflict: string | null; merged?: FormerProduct } {
  const nameKey = key(name)
  // Wildcard-aware (Sep 15 2026 ruling): a real-vs-broken barcode pair
  // within the same name is the SAME identity. When more than one candidate
  // still matches -- only reachable when the sheet's barcode is broken/
  // empty and the catalog already holds two-plus real barcodes under this
  // name -- the ambiguity is surfaced for manual review below rather than
  // silently guessed at, same as an already-duplicated catalog today.
  //
  // The wildcard half of the rule is scoped to "same name" (the owner's
  // ruling opens "for same name 100% products"); with NO name at all on the
  // sheet there is no group to scope it to, so a nameless row only ever
  // matches an EXACT real-barcode candidate, never wildcards onto every
  // broken-barcode product in the whole catalog regardless of name.
  const candidates = nameKey
    ? products.filter((product) => key(product.name) === nameKey && barcodeIdentityMatches(product.barcode, barcode))
    : products.filter((product) => identityBarcodeKey(product.barcode) === identityBarcodeKey(barcode) && identityBarcodeKey(barcode))
  if (candidates.length === 1) return { product: candidates[0], conflict: null }
  if (candidates.length > 1) {
    // More than one row IS this identity, i.e. the catalog already holds
    // duplicates. An explicitly named batch owned by exactly one of them still
    // settles it (another receipt may share that lot option while its event
    // cost stays on the movement/received-cost ledger, never on
    // products.cost_price_usd); otherwise the row is reviewable, never
    // actionable.
    const batchKey = key(batchLabel)
    const sameBatch = batchKey
      ? candidates.filter((product) => (product.batch_keys || []).some((value) => key(value) === batchKey))
      : []
    if (sameBatch.length === 1) return { product: sameBatch[0], conflict: null }
    if (sameBatch.length > 1) return { product: null, conflict: `Received date "${batchLabel}" belongs to ${sameBatch.length} matching product rows; choose the exact row.` }
    return {
      product: null,
      conflict: nameKey
        ? `Name/barcode match ${candidates.length} product rows; merge the exact duplicates before importing.`
        : `Barcode ${barcode} matches ${candidates.length} products; add the product name so the right row is chosen.`,
    }
  }
  // Nothing is called this today. The product that carries on what was called this takes the row; two of them are no answer.
  const now = products.flatMap((product) => { const before = product.was?.find((entry) => isSameArticle({ name, barcode }, entry)); return before ? [{ product, before }] : [] })
  if (now.length > 1) return { product: null, conflict: `Name/barcode match ${now.length} product rows; merge the exact duplicates before importing.` }
  return now.length ? { product: now[0].product, conflict: null, ...(now[0].before.id === now[0].product.id ? {} : { merged: now[0].before }) } : { product: null, conflict: null }
}

const withBarcode = (product: { name: string; barcode?: string | null }) => (text(product.barcode) ? `${product.name} (${text(product.barcode)})` : product.name)

export function resolveUnifiedStockImportRows(
  rawRows: Array<Record<string, unknown> & { _rowNumber?: number }>,
  mode: StockActionMode,
  products: UnifiedStockCatalogProduct[],
  branches: UnifiedStockBranch[],
  currentStock: UnifiedStockCurrent[],
  // The landing branch the operator confirmed for a column addressed to a retired branch (CUTOVER-LR).
  branchOptions: ImportBranchRequestOptions = {},
  // `${row}:${branch}` of what an earlier run of this import wrote.
  written: ReadonlySet<string> = new Set(),
  // For counts of past days: what moved after the earliest of them, and which day is today.
  movedLater: { today: string; rows: readonly StockMovedOnDay[] } | null = null,
): UnifiedStockResolvedRow[] {
  const branchIndex = indexCanonicalImportBranches(branches)
  const branchForSlot = (slot: 'shop' | 'warehouse' | 'store') => resolveImportBranchRequest(branchIndex, slot, branchOptions)
  const stockRows: StockActionRow[] = []
  const provisional: UnifiedStockResolvedRow[] = []
  const newBatchIdentityByKey = new Map<string, string>()
  const current = currentStock.map((entry) => ({
    branchId: entry.branchId,
    productKey: `product:${entry.productId}`,
    quantity: Number(entry.quantity) || 0,
  }))

  rawRows.forEach((raw, index) => {
    const rowNumber = Number(raw._rowNumber) > 0 ? Number(raw._rowNumber) : index + 2
    const name = text(raw.name)
    // Khmer-layout scanner digits become ASCII, so matching, the new-product identity and the created barcode agree.
    const barcode = foldNativeDigits(text(raw.barcode))
    // The sheet's bare `date` header names no format, so it keeps the only
    // meaning it has ever had -- month-first -- and says so explicitly rather
    // than leaning on a default. This is a FILE the shop already owns, not a
    // field anyone types into the app; see unifiedStockImport.ts for the
    // client-side mirror of the same ruling.
    const date = normalizeToIsoDate(text(raw.date), 'month-first') || ''
    const action = text(raw.action)
    const shop = optionalQuantity(raw.shop)
    const warehouse = optionalQuantity(raw.warehouse)
    const store = optionalQuantity(raw.store)
    const selling = optionalMoney(raw.selling_price, 'selling price', true)
    // Wholesale price -- the sheet column renamed from vip_price by migration
    // 0111. The legacy vip_price / special_price spellings still resolve here:
    // per the owner's ruling that column always carried wholesale numbers, so
    // an old sheet headed "VIP price" IS a wholesale sheet and reading it as
    // absent would silently drop the operator's real prices on every re-import
    // of a file exported before the rename. An explicit wholesale_price wins,
    // being the one header that unambiguously names the tier it means. Mirrors
    // unifiedStockImport.ts's HEADER_ALIASES on the frontend side.
    const wholesale = optionalMoney(raw.wholesale_price ?? raw.vip_price ?? raw.special_price, 'Wholesale price', true)
    const cost = optionalMoney(raw.cost_price, 'cost price')
    const errors = [shop.error, warehouse.error, store.error, selling.error, wholesale.error, cost.error].filter((value): value is string => !!value)
    if (mode === 'direct' && !isKnownStockAction(action)) errors.push(`The action "${action}" is not known. Write add or sale, or leave it empty.`)
    if (!name && !barcode) errors.push('Name or barcode is required.')
    if (!date) errors.push('Date must be mm/dd/yyyy (month first, as this column has always been) or yyyy-mm-dd.')
    if (![shop, warehouse, store].some((cell) => cell.value != null || cell.error)) errors.push('Enter a shop, warehouse or store quantity.')

    const batchLabel = text(raw.batch)
    const effectiveBatchLabel = batchLabel || (date ? String(dateToBatchCode(date)) : '')
    const matched = matchProduct(name, barcode, effectiveBatchLabel, products)
    const productName = matched.product?.name || name
    // The identity a row that must CREATE will get, and the key sibling rows in
    // the same file group on. It is the same question matchProduct asks of the
    // catalog: name group + folded barcode. Cost used to be part of it, so one
    // file listing the same article at two prices minted two products, and the
    // raw barcode used to be part of it, so '0601' and '601' in one file minted
    // the twin pair N15 exists to remove.
    // The class-folded key, not the raw leading-zero-only fold: a broken/
    // short/word barcode folds to '' here, same as an empty one, so two
    // sheet rows for one NEW same-name product that both lack a real
    // barcode collapse to one identity ("if both is empty merge into one
    // empty"). A real-vs-broken pair across two would-be-new rows is a
    // narrower remaining gap (this key alone cannot express the wildcard
    // when one row IS real and the other is not); matchProduct's wildcard
    // already covers the common case of matching against the EXISTING
    // catalog, which is where the barcode-omitted sheet row usually lands.
    // A count of a merged product is a count of a part: it is no count of the product that was kept.
    const countOfPart = mode === 'reconcile' ? matched.merged : undefined
    let identityKey = countOfPart ? `merged:${countOfPart.id}` : matched.product
      ? `product:${matched.product.id}`
      : `new:${key(productName)}|${identityBarcodeClassKey(barcode)}`
    if (!matched.product && key(productName) && identityBarcodeKey(barcode) && key(effectiveBatchLabel)) {
      const batchOwnerKey = `${key(productName)}|${identityBarcodeKey(barcode)}|batch:${key(effectiveBatchLabel)}`
      const earlierIdentity = newBatchIdentityByKey.get(batchOwnerKey)
      if (earlierIdentity) identityKey = earlierIdentity
      else newBatchIdentityByKey.set(batchOwnerKey, identityKey)
    }
    const conflicts = matched.conflict ? [matched.conflict] : []
    const branchRefs: UnifiedStockResolvedRow['branchRefs'] = []
    const slotLabel = { shop: 'Shop', warehouse: 'Warehouse', store: 'Store' } as const
    ;(['shop', 'warehouse', 'store'] as const).forEach((slot, slotIndex) => {
      const parsed = slot === 'shop' ? shop.value : slot === 'warehouse' ? warehouse.value : store.value
      if (parsed == null) return
      const resolution = branchForSlot(slot)
      const branch = resolution?.branch ?? null
      branchRefs.push({
        slot,
        branchId: branch?.id ?? -(slotIndex + 1),
        branchName: branch?.name || slotLabel[slot],
        pending: !branch,
        value: parsed,
        ...(resolution?.addressedName ? { addressedName: resolution.addressedName } : {}),
        ...(resolution?.addressedBranchId != null ? { addressedBranchId: resolution.addressedBranchId } : {}),
        ...(resolution?.redirectPending ? { redirectPending: true } : {}),
      })
    })
    // Columns that land on ONE branch (after the consolidation every column does)
    // are one change to that branch: Add / Remove add up, and a Set (reconcile)
    // is the SUM of the given columns as the branch's one total. Each branch is
    // therefore planned once -- two plans against the same current quantity would
    // overwrite each other.
    const perBranch = new Map<number, { branchId: number; value: number; refs: typeof branchRefs }>()
    for (const ref of branchRefs) {
      const entry = perBranch.get(ref.branchId)
      if (entry) { entry.value += ref.value; entry.refs.push(ref) } else perBranch.set(ref.branchId, { branchId: ref.branchId, value: ref.value, refs: [ref] })
    }
    if (countOfPart && [...perBranch.keys()].some((branchId) => !written.has(`${rowNumber}:${branchId}`))) {
      errors.push(`${withBarcode({ name, barcode })} was merged into ${withBarcode(matched.product!)}. Write ${withBarcode(matched.product!)} in this row, with the count of both.`)
    }
    const owners = !matched.product && !matched.conflict && name && identityBarcodeClassKey(barcode)
      ? products.filter((product) => identityBarcodeClassKey(product.barcode) === identityBarcodeClassKey(barcode)) : []
    const combined = [...perBranch.values()].filter((entry) => entry.refs.length > 1 && !entry.refs[0].pending)
    const branchNotes = combined
      .map((entry) => `${entry.refs.map((ref) => `${slotLabel[ref.slot]} ${ref.value}`).join(' + ')} -> ${entry.refs[0].branchName} ${entry.value}`)
    // The sheet's own column names (shop / warehouse / store) as the file spelled them, and the branch name as data.
    const branchNoteDetails = combined.map((entry) => ({
      code: 'stock_import_branch_routing' as const,
      params: { columns: entry.refs.map((ref) => `${ref.slot} ${ref.value}`).join(' + '), branch: entry.refs[0].branchName, total: entry.value },
    }))

    const above = (given: number | null, stored: number | null | undefined) => (given != null && given > (Number(stored) || 0) ? given : undefined)
    const raises = matched.product ? { selling: above(selling.value, matched.product.selling_price_usd), wholesale: above(wholesale.value, matched.product.wholesale_price_usd) } : {}

    const resolved: UnifiedStockResolvedRow = {
      rowNumber,
      ...(raises.selling != null || raises.wholesale != null ? { raisesPrice: raises } : {}),
      identifier: barcode || name,
      productId: matched.product?.id ?? null,
      productName,
      ...(key(name) !== key(productName) ? { sheetName: name } : {}),
      ...(owners.length === 1 ? { barcodeOwner: { id: owners[0].id, name: owners[0].name } } : {}),
      barcode,
      identityKey,
      date,
      action,
      sellingPriceUsd: selling.value ?? matched.product?.selling_price_usd ?? null,
      wholesalePriceUsd: wholesale.value ?? matched.product?.wholesale_price_usd ?? null,
      costPriceUsd: cost.value,
      sheetCostPriceUsd: cost.value,
      batchLabel: batchLabel || null,
      supplier: text(raw.supplier).replace(/\s{2,}/g, ' ').slice(0, 120),
      freeGoods: parseFreeGoodsFlag(raw.free_goods),
      branchRefs,
      ...(branchNotes.length ? { branchNotes, branchNoteDetails } : {}),
      plan: null,
      conflicts,
      errors,
    }
    provisional.push(resolved)
    stockRows.push({
      rowNumber,
      branchValues: [...perBranch.values()].map((entry) => ({ branchId: entry.branchId, value: entry.value })),
      date,
      action,
      sellingPriceUsd: resolved.sellingPriceUsd,
      wholesalePriceUsd: resolved.wholesalePriceUsd,
      costPriceUsd: resolved.costPriceUsd,
      batchLabel: resolved.batchLabel,
      isNewProduct: !matched.product,
    })
  })

  const provisionalByRow = new Map(provisional.map((row) => [row.rowNumber, row]))
  const movedOn = new Map<string, StockMovedOnDay[]>()
  for (const entry of movedLater?.rows ?? []) {
    const pair = `${entry.productId}|${entry.branchId}`
    movedOn.set(pair, [...(movedOn.get(pair) ?? []), entry])
  }
  const movedSince = (row: StockActionRow, branchId: number): number | null => {
    const productId = provisionalByRow.get(row.rowNumber)?.productId
    if (!movedLater || productId == null || !row.date || row.date >= movedLater.today) return null
    return (movedOn.get(`${productId}|${branchId}`) ?? []).reduce((sum, entry) => (entry.day > row.date ? sum + Number(entry.quantity) : sum), 0)
  }
  const refusalOf = (plan: StockActionPlan, read: UnifiedStockResolvedRow): string | null => {
    const refs = read.branchRefs
    const nameOf = (branchId: number) => String(branches.find((entry) => Number(entry.id) === branchId)?.name ?? '').trim()
    if (plan.soldSince) {
      return new DatedCountSoldSinceError({ product: read.productName || read.identifier, branch: nameOf(plan.soldSince.branchId), date: read.date, count: plan.soldSince.counted, out: plan.soldSince.out }).message
    }
    if (plan.contradicts) return `Row ${plan.contradicts.rowNumber} already counts this product at ${nameOf(plan.contradicts.branchId)}. Keep one count per product and branch.`
    return unknownBranchRefusal(plan, refs) ?? planRefusal(plan, (branchId) => {
      const branch = branches.find((entry) => Number(entry.id) === branchId)
      return branch && !(branchIndex.byRole.get('shop') ?? []).includes(branch) ? nameOf(branchId) : null
    })
  }
  const resolution = resolveStockActions(stockRows, current, mode, (row) => provisionalByRow.get(row.rowNumber)?.identityKey || `row:${row.rowNumber}`, (row, plan) => {
    const read = provisionalByRow.get(row.rowNumber)
    return Boolean(read) && !read!.errors.length && !(read!.productId == null && read!.conflicts.length > 0) && !refusalOf(plan, read!)
  }, (row, branchId) => written.has(`${row.rowNumber}:${branchId}`), movedSince)
  const planByRow = new Map(resolution.plans.map((plan) => [plan.rowNumber, plan]))
  return provisional.map((row) => {
    // An ambiguous catalog identity is reviewable, but never actionable.
    // Treating it as a new product would duplicate an existing item merely
    // because two candidates shared a barcode/name. A later reviewer choice
    // can provide the exact product; until then apply must have no plan.
    const unresolvedIdentity = row.productId == null && row.conflicts.length > 0
    const plan = row.errors.length || unresolvedIdentity ? null : planByRow.get(row.rowNumber) || null
    const refusal = plan ? refusalOf(plan, row) : null
    if (refusal) return { ...row, plan: null, errors: [refusal], refusedAlone: true }
    const sharesBarcode = plan && row.barcodeOwner ? [`Barcode ${row.barcode} belongs to ${row.barcodeOwner.name}. This row makes ${row.productName} as a new product.`] : []
    return { ...row, plan, conflicts: [...row.conflicts, ...(plan?.conflicts || []), ...sharesBarcode] }
  })
}

/** A column that names no one active branch: nothing can be written there, and a new product must not be made without its stock. */
function unknownBranchRefusal(plan: StockActionPlan, refs: UnifiedStockResolvedRow['branchRefs']): string | null {
  const moved = new Set(plan.branchActions.filter((step) => step.quantity > 0).map((step) => step.branchId))
  const unknown = refs.find((ref) => ref.pending && moved.has(ref.branchId))
  return unknown ? `Branch "${unknown.branchName}" must uniquely match an existing active Shop or Warehouse.` : null
}

/** A row is written whole or not at all. A rise is a delivery and a typed sale is part of the day's receipt: two writers, so no row may hold both. */
function planRefusal(plan: StockActionPlan, nameIfNotSelling: (branchId: number) => string | null): string | null {
  const steps = (direction: 'add' | 'sale') => plan.branchActions.filter((step) => step.direction === direction && step.quantity > 0)
  if (steps('add').length && steps('sale').length) return 'One branch goes up and the other goes down. Put each branch on its own row.'
  const closed = steps('sale').map((step) => nameIfNotSelling(step.branchId)).find(Boolean)
  return closed ? `${closed} does not sell, so a drop there cannot be written as a sale. To lower its stock use Inventory, Import, Set exact count.` : null
}
