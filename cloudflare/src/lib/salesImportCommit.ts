import { executeStockTransaction } from './stockTransaction'
import { loyaltyAccrualSql } from './loyaltyEligibility'
import { productStockGuardError, productStockGuardStatement } from './productStockGuard'
import type { D1Compat } from './db'
import { businessDateTimeId, normalizeClientReceiptNumber, planBusinessDateTimeNumbers, uniqueBusinessDateTimeNumber } from './receiptNumber'
import { RIEL_CASH_NOT_HUNDREDS, rielCashAmountValid, saleStoredState } from './saleStatusResolution'
import { isCashPaymentMethod } from './paymentMethodRegistry'
import { branchCanSell } from './branchRoles'
import { actorSnapshot, type ActorLike } from './actorSnapshot'
import { WAREHOUSE_NOT_SELLABLE_ERROR, sellingBranchConditionSql } from './branchRoleGuards'
import { buildSaleCreationSnapshot } from './saleCreationSnapshot'
import { isAnonymousCustomer } from './anonymousCustomer'
import { salesReceiptArrived } from './salesImportPresent'
import { BRANCH_REDIRECT_REQUIRED_CODE, BRANCH_REDIRECT_REQUIRED_ERROR, branchEffectGuardPredicate } from './branchEffect'

// 100, not 50, since Part 388: the real Aug-28 sales history holds three
// genuine receipts of 86/58/55 lines (big wholesale orders) that the old
// 50-line cap rejected wholesale -- measured, the only three receipts the
// full-migration simulation could not store. 100 admits every real
// receipt seen while still bounding a malformed group; the Workers-Paid
// plan's raised cpu_ms makes the larger atomic write comfortable.
export const MAX_HISTORICAL_SALE_LINES = 100

type SaleImportData = Record<string, unknown> & {
  items: Array<Record<string, unknown>>
  sale_status: string
  receipt_number: string | null
  created_at: string | null
}

export type HistoricalSaleCommitResult = { alreadyApplied: boolean; clientRequestId: string }

// Re-mints after losing an in-batch receipt race before failing the row; each
// retry re-runs the whole atomic batch, so the bound caps a burst's cost.
// Same bound as POST /api/sales. A race with a sale from OUTSIDE the import is
// all this covers: receipts of one import never race each other, because the
// window plans their numbers up front (planHistoricalSaleReceiptNumbers).
const RECEIPT_NUMBER_RETRY_LIMIT = 3

const historicalSaleClientRequestId = (jobId: string, rowNumber: number) => `sales-import:${jobId}:${rowNumber}`

// The moment a receipt number is minted from: the sale's own moment, or the run's when the file has none (or an
// unreadable one). Shared by the writer and the planner so both stamp a receipt identically.
const historicalSaleMintMoment = (createdAt: string | null | undefined, nowIso: string): Date => {
  const moment = new Date(createdAt || nowIso)
  return Number.isNaN(moment.getTime()) ? new Date(nowIso) : moment
}

/**
 * Numbers a whole window of receipts at once. Receipts that share a sale moment (an old system's date-only dates put a
 * whole day on one second) are committed concurrently, and probing for "the first free number" gives every one of them
 * the same answer. The k-th receipt of a moment instead takes the k-th number that no OTHER sale holds, so the numbers
 * are distinct however the batches interleave and identical when the window is replayed after a cut: a sale this same
 * window already committed does not count as taken, it is simply planned the same number again.
 * One read per window. Pass the result to applyHistoricalSaleImport as `plannedReceiptNumber`.
 */
export async function planHistoricalSaleReceiptNumbers(
  db: D1Compat,
  jobId: string,
  receipts: ReadonlyArray<{ rowNumber: number; data: unknown }>,
  nowIso: string,
): Promise<Map<number, string>> {
  const entries = receipts.map(({ rowNumber, data }) => {
    const sale = data as { receipt_number?: unknown; created_at?: string | null }
    return {
      key: rowNumber,
      moment: historicalSaleMintMoment(sale.created_at, nowIso),
      supplied: normalizeClientReceiptNumber(typeof sale.receipt_number === 'string' ? sale.receipt_number.trim() : ''),
    }
  })
  if (!entries.length) return new Map()
  const stamps = [...new Set(entries.map((entry) => businessDateTimeId(entry.moment)))]
  const windowRequests = new Set(entries.map((entry) => historicalSaleClientRequestId(jobId, entry.key)))
  // Every number of a stamp is the stamp itself or the stamp plus a "-suffix", so a range scan from the stamp up to
  // (not including) "stamp." reads exactly those, through idx_sales_receipt_number.
  const held = await db.prepare(`SELECT s.receipt_number AS receipt_number, s.client_request_id AS client_request_id
    FROM json_each(@stamps) stamp JOIN sales s ON s.receipt_number >= stamp.value AND s.receipt_number < stamp.value || '.'`)
    .all<{ receipt_number: string; client_request_id: string | null }>({ stamps: JSON.stringify(stamps) })
  const taken = new Set(held.filter((sale) => !windowRequests.has(String(sale.client_request_id))).map((sale) => sale.receipt_number))
  // A receipt that brought a valid business number of its own keeps it, so no sibling may be planned onto it.
  for (const entry of entries) if (entry.supplied) taken.add(entry.supplied)
  return planBusinessDateTimeNumbers(entries, taken)
}

const pendingGuard = `(SELECT status FROM import_sales_commits WHERE job_id = @job_id AND group_key = @group_key) = 'pending'`

const currentBatchReferencesGuard = `NOT EXISTS (
  SELECT 1
  FROM json_each(@batch_refs_json) expected
  LEFT JOIN product_batches pb
    ON pb.id = CAST(json_extract(expected.value, '$.batch_id') AS INTEGER)
  LEFT JOIN branch_batch_stock bbs
    ON bbs.batch_id = pb.id AND bbs.branch_id = @branch_id
  WHERE pb.id IS NULL
     OR pb.variant_product_id != CAST(json_extract(expected.value, '$.product_id') AS INTEGER)
     OR COALESCE(pb.is_active, 0) != 1
     OR lower(trim(COALESCE(pb.lot_code, ''))) != lower(trim(CAST(json_extract(expected.value, '$.batch_label') AS TEXT)))
     OR bbs.batch_id IS NULL
     OR (SELECT COUNT(*)
         FROM product_batches matching_pb
         WHERE matching_pb.variant_product_id = CAST(json_extract(expected.value, '$.product_id') AS INTEGER)
           AND COALESCE(matching_pb.is_active, 0) = 1
           AND lower(trim(COALESCE(matching_pb.lot_code, ''))) = lower(trim(CAST(json_extract(expected.value, '$.batch_label') AS TEXT)))) != 1
)`

// The classifier and writer pre-read are previews. Keep the selected branch
// and the global selling-branch identity inside the same D1 transaction as
// every sale, stock, movement, and idempotency-ledger write. This also
// protects receipts with no batch/lot reference, where currentBatchReferencesGuard
// is vacuous. "Selling" is the branch ROLE (sellingBranchConditionSql, the one
// definition POS and every sale write use), never the display name: after the
// branch consolidation the only active selling branch is called LC Store.
const currentSaleBranchGuard = `EXISTS (
  SELECT 1
  FROM branches selected_shop
  WHERE selected_shop.id = @branch_id
    AND ${sellingBranchConditionSql('selected_shop')}
) AND (
  SELECT COUNT(*)
  FROM branches active_shop
  WHERE ${sellingBranchConditionSql('active_shop')}
) = 1`

const currentImportReferencesGuard = `(${currentSaleBranchGuard}) AND (${currentBatchReferencesGuard})`

// Exact SQL equivalent of phone.ts canonicalizePhone(). The classifier uses
// that helper in JavaScript; the commit guard must independently reconstruct
// the same digits-only key so a concurrent differently formatted duplicate
// cannot bypass the match-uniqueness check when phone_normalized is absent.
const currentCustomerPhoneKeySql = (column: string): string => `(SELECT
  CASE WHEN length(raw_digits) IN (11,12) AND substr(raw_digits,1,3)='855'
    THEN '0'||substr(raw_digits,4) ELSE raw_digits END
  FROM (
    WITH RECURSIVE phone_chars(pos,digits) AS (
      SELECT 1,''
      UNION ALL
      SELECT pos+1,digits||CASE
        WHEN substr(COALESCE(${column},''),pos,1) GLOB '[0-9]'
          THEN substr(COALESCE(${column},''),pos,1)
        WHEN unicode(substr(COALESCE(${column},''),pos,1)) BETWEEN 6112 AND 6121
          THEN CAST(unicode(substr(COALESCE(${column},''),pos,1))-6112 AS TEXT)
        ELSE '' END
      FROM phone_chars
      WHERE pos<=length(COALESCE(${column},''))
    )
    SELECT digits AS raw_digits FROM phone_chars ORDER BY pos DESC LIMIT 1
  ))`

/** Commit one reviewed historical receipt as an indivisible, retry-safe unit. */
export async function applyHistoricalSaleImport(
  db: D1Compat,
  // `accrueLoyalty` is the import-time choice the operator makes on the
  // review screen (default OFF -- migrated history should not inflate
  // balances, which are summed from sales). Set true only when the operator
  // explicitly opts a sales import into earning points.
  // `plannedReceiptNumber` is this receipt's number from planHistoricalSaleReceiptNumbers; without one the writer probes.
  input: { jobId: string; rowNumber: number; data: SaleImportData; nowIso: string; actor: ActorLike; accrueLoyalty?: boolean; plannedReceiptNumber?: string | null },
): Promise<HistoricalSaleCommitResult> {
  const jobId = String(input.jobId || '').trim()
  const rowNumber = Number(input.rowNumber)
  const d = input.data
  if (!jobId) throw new Error('Import job id is required')
  if (!Number.isSafeInteger(rowNumber) || rowNumber <= 0) throw new Error('Sale import row number is invalid')
  if (!Array.isArray(d.items) || d.items.length === 0) throw new Error(`Sale on row ${rowNumber} has no items`)
  if (d.items.length > MAX_HISTORICAL_SALE_LINES) {
    // "Safety limit", no plan name: the constant's own comment above holds
    // the real bound (largest genuine receipt = 86 lines; malformed groups
    // stay rejected) -- naming a billing plan in the operator-facing error
    // went stale the day the plan changed (A4).
    throw new Error(`Sale on row ${rowNumber} exceeds the ${MAX_HISTORICAL_SALE_LINES}-line safety limit; split it into smaller receipts.`)
  }
  // Riel paid by a cash method is whole 100-riel notes (owner, 27 Oct 2026). The sheet has one method column and one riel
  // column, so the riel is cash when every method it names is cash (a mixed 'Cash + ABA' cannot say which part is cash).
  const importMethods = String(d.payment_method || 'Cash').split('+').map((method) => method.trim()).filter(Boolean)
  if (!rielCashAmountValid(d.amount_paid_khr) && importMethods.length && importMethods.every((method) => isCashPaymentMethod(method))) {
    throw Object.assign(new Error(`Sale on row ${rowNumber}: riel paid in cash must be whole 100 riel notes.`), { code: RIEL_CASH_NOT_HUNDREDS })
  }

  const groupKey = `row:${rowNumber}`
  const clientRequestId = historicalSaleClientRequestId(jobId, rowNumber)
  const existing = await db.prepare(`
    SELECT status FROM import_sales_commits WHERE job_id = @job_id AND group_key = @group_key
  `).get<{ status: string }>({ job_id: jobId, group_key: groupKey })
  if (existing?.status === 'applied') return { alreadyApplied: true, clientRequestId }

  // A reviewed import still creates a real sale. Resolve the recorded branch
  // from the database rather than trusting the CSV's branch_name snapshot,
  // and require every line to use that same active Shop.
  const saleHeaderBranchId = Number(d.branch_id)
  const lineBranchIds = d.items.map((item) => Number(item.branch_id ?? saleHeaderBranchId))
  if (!Number.isSafeInteger(saleHeaderBranchId) || saleHeaderBranchId <= 0
    || lineBranchIds.some((branchId) => !Number.isSafeInteger(branchId) || branchId <= 0 || branchId !== saleHeaderBranchId)) {
    throw new Error(WAREHOUSE_NOT_SELLABLE_ERROR)
  }
  const saleBranch = await db.prepare(`
    SELECT id, name, role, is_active,
      (SELECT COUNT(*) FROM branches active_shop
       WHERE ${sellingBranchConditionSql('active_shop')}) AS active_shop_count
    FROM branches WHERE id = @branchId LIMIT 1
  `).get<{ id: number; name: string | null; role: string | null; is_active: number | null; active_shop_count: number }>({ branchId: saleHeaderBranchId })
  // A receipt that still names a disabled branch (CUTOVER-LR): the import never records it there, and never moves it
  // anywhere the operator did not confirm. Coded, so it reads as the redirect the operator must choose.
  const disabledSaleBranch = !!saleBranch && Number(saleBranch.is_active ?? 0) !== 1
  if (disabledSaleBranch || d.branch_redirect_pending) {
    throw Object.assign(new Error(BRANCH_REDIRECT_REQUIRED_ERROR), { code: BRANCH_REDIRECT_REQUIRED_CODE })
  }
  if (!saleBranch || Number(saleBranch.is_active ?? 0) !== 1 || !branchCanSell(saleBranch) || Number(saleBranch.active_shop_count) !== 1) {
    throw new Error(WAREHOUSE_NOT_SELLABLE_ERROR)
  }
  // A receipt addressed to a retired branch ("Shop") that the operator confirmed onto this one: the pair is re-proved
  // inside the batch and the restock movements keep the addressed label. Absent while every branch is active.
  const redirectedFrom = Number(d.branch_redirect_addressed_id)
  const redirected = Number.isSafeInteger(redirectedFrom) && redirectedFrom > 0
  const addressedBranchName = redirected ? String(d.branch_addressed_name || '').trim() || null : null
  const normalizedItems: Array<Record<string, unknown>> = d.items.map((item) => ({ ...item, branch_id: saleHeaderBranchId }))

  // Classification is a preview and may be separated from queue apply by
  // minutes. Seal every explicit lot identity again at the writer boundary:
  // the batch must still be active, belong to this product, retain the exact
  // normalized label, and be allocated at the Shop branch. A blank batch is
  // still a valid unallocated historical line; a half-specified identity is
  // never silently converted to one.
  const batchReferences = normalizedItems.flatMap((item) => {
    const batchId = Number(item.batch_id)
    const batchLabel = String(item.batch_label ?? '').trim()
    if ((!Number.isSafeInteger(batchId) || batchId <= 0) && !batchLabel) return []
    if (!Number.isSafeInteger(batchId) || batchId <= 0 || !batchLabel) {
      throw new Error(`Sale on row ${rowNumber} has an incomplete received-date identity`)
    }
    const productId = Number(item.product_id)
    if (!Number.isSafeInteger(productId) || productId <= 0) {
      throw new Error(`Sale on row ${rowNumber} has an invalid product for received date "${batchLabel}"`)
    }
    return [{ batch_id: batchId, product_id: productId, batch_label: batchLabel }]
  })
  const uniqueBatchReferences = [...new Map(batchReferences.map((reference) => [
    `${reference.batch_id}\u0001${reference.product_id}\u0001${reference.batch_label.trim().toLowerCase()}`,
    reference,
  ])).values()]
  const batchRefsJson = JSON.stringify(uniqueBatchReferences)
  const invalidBatchReferences = await db.prepare(`
    SELECT COUNT(*) AS n
    FROM json_each(@batch_refs_json) expected
    LEFT JOIN product_batches pb
      ON pb.id = CAST(json_extract(expected.value, '$.batch_id') AS INTEGER)
    LEFT JOIN branch_batch_stock bbs
      ON bbs.batch_id = pb.id AND bbs.branch_id = @branch_id
    WHERE pb.id IS NULL
       OR pb.variant_product_id != CAST(json_extract(expected.value, '$.product_id') AS INTEGER)
       OR COALESCE(pb.is_active, 0) != 1
       OR lower(trim(COALESCE(pb.lot_code, ''))) != lower(trim(CAST(json_extract(expected.value, '$.batch_label') AS TEXT)))
       OR bbs.batch_id IS NULL
       OR (SELECT COUNT(*)
           FROM product_batches matching_pb
           WHERE matching_pb.variant_product_id = CAST(json_extract(expected.value, '$.product_id') AS INTEGER)
             AND COALESCE(matching_pb.is_active, 0) = 1
             AND lower(trim(COALESCE(matching_pb.lot_code, ''))) = lower(trim(CAST(json_extract(expected.value, '$.batch_label') AS TEXT)))) != 1
  `).get<{ n: number }>({ batch_refs_json: batchRefsJson, branch_id: saleHeaderBranchId })
  if (Number(invalidBatchReferences?.n || 0) > 0) {
    throw new Error(`Sale on row ${rowNumber} references a received date that is missing, inactive, assigned to another product, renamed, or unavailable at the Shop`)
  }

  // A sales CSV's receipt_number column carries whatever the source system
  // called the order -- very often the old system's `NNNNNN@YYYY-MM-DD`
  // invoice label, which is exactly the shape the 2026-09-02 reconciliation
  // pack put on 15,004 live rows (migration 0107 repaired those). An import
  // must not be able to put it back. A foreign label is preserved in
  // legacy_receipt_number -- it is the operator's own key back to the source
  // file, and sales search folds the column into its haystack -- while the
  // sale itself gets a business receipt id minted from the sale's OWN moment,
  // so an imported 2024 receipt reads like the POS would have minted it that
  // day, not like the day the import ran.
  const createdAt = d.created_at || input.nowIso
  const suppliedReceipt = typeof d.receipt_number === 'string' ? d.receipt_number.trim() : ''
  const ownReceipt = normalizeClientReceiptNumber(suppliedReceipt)
  // receipt_number carries no UNIQUE index, so the probe only picks a
  // CANDIDATE: the write batch re-asserts uniqueness in-transaction
  // (receiptFreeGuard below) and a lost race re-mints, bounded by
  // RECEIPT_NUMBER_RETRY_LIMIT. Only a number minted here is minted again: a
  // receipt whose own number the shop has by now is refused, for it may be the same sale.
  const receiptNumberTaken = async (candidate: string) =>
    !!(await db.prepare('SELECT 1 AS hit FROM sales WHERE receipt_number = ? LIMIT 1').get([candidate]))
  // J7: a re-mint reads its ten candidates in ONE statement (one bound JSON param).
  const receiptNumbersTaken = async (candidates: string[]) =>
    (await db.prepare('SELECT receipt_number AS hit FROM sales WHERE receipt_number IN (SELECT value FROM json_each(?))').all<{ hit: string }>([JSON.stringify(candidates)])).map((row) => row.hit)
  let plannedReceiptNumber = input.plannedReceiptNumber || null
  const mintReceiptNumber = async () => {
    // The planned number is tried once; a lost race re-probes from the current state.
    if (plannedReceiptNumber) {
      const planned = plannedReceiptNumber
      plannedReceiptNumber = null
      return planned
    }
    return uniqueBusinessDateTimeNumber('', receiptNumbersTaken, historicalSaleMintMoment(createdAt, input.nowIso))
  }
  let receiptNumber = ownReceipt || await mintReceiptNumber()
  const legacyReceiptNumber = ownReceipt ? null : suppliedReceipt || null
  const importedCustomerId = Number(d.customer_id)
  const hasImportedCustomer = Number.isSafeInteger(importedCustomerId) && importedCustomerId > 0
  const importedCustomerReference = hasImportedCustomer
    ? await db.prepare('SELECT id,name,phone,phone_normalized,is_anonymous FROM customers WHERE id=?').get<{
      id: number
      name: string | null
      phone: string | null
      phone_normalized: string | null
      is_anonymous: number | null
    }>([importedCustomerId])
    : null
  const importedCustomerIsAnonymous = isAnonymousCustomer(importedCustomerReference)
  const effectiveImportedCustomerId = hasImportedCustomer && !importedCustomerIsAnonymous ? importedCustomerId : null
  const effectiveImportedCustomerName = importedCustomerIsAnonymous ? null : d.customer_name
  const effectiveImportedCustomerPhone = importedCustomerIsAnonymous ? null : d.customer_phone
  const effectiveImportedCustomerAddress = importedCustomerIsAnonymous ? null : d.customer_address
  const customerMatchBasis = String(d.customer_match_basis || '').trim()
  const customerMatchKey = String(d.customer_match_key || '').trim()
  const hasCustomerMatchFingerprint = Object.prototype.hasOwnProperty.call(d, 'customer_match_name_snapshot')
    && Object.prototype.hasOwnProperty.call(d, 'customer_match_phone_snapshot')
    && Object.prototype.hasOwnProperty.call(d, 'customer_match_phone_normalized_snapshot')
  if (effectiveImportedCustomerId != null && (!(customerMatchBasis === 'phone' || customerMatchBasis === 'name') || !customerMatchKey || !hasCustomerMatchFingerprint)) {
    throw new Error(`Sale on row ${rowNumber} has stale customer matching evidence; re-analyze the import before applying it.`)
  }
  const hasImportedCustomerName = Boolean(String(effectiveImportedCustomerName ?? '').trim())
  const importedMembershipNumber = String(d.membership_number ?? '').trim()
  const importedMembershipDiscountUsd = Number(d.membership_discount_usd) || 0
  const importedMembershipDiscountKhr = Number(d.membership_discount_khr) || 0
  const importedMembershipPoints = Number(d.membership_points_redeemed) || 0
  const hasImportedMembershipEvidence = !importedCustomerIsAnonymous && (Boolean(importedMembershipNumber)
    || importedMembershipDiscountUsd !== 0
    || importedMembershipDiscountKhr !== 0
    || importedMembershipPoints !== 0)
  // The CSV word (prepared jobs carry it too) stored in the two-status model
  // (owner, 20 Oct 2026): returned/partial_return become the return tag of a
  // Completed sale and awaiting_delivery the delivery tag. History raises no
  // return-review flag.
  const stored = saleStoredState(d)
  // A function of the receipt number: a receipt-race retry rebuilds it.
  const buildCreationSnapshotFor = (snapshotReceiptNumber: string) => buildSaleCreationSnapshot({
    origin: 'sales_import',
    recordedAt: input.nowIso,
    saleAt: createdAt,
    receiptNumber: snapshotReceiptNumber,
    actor: input.actor,
    cashierId: d.cashier_id,
    cashierName: d.cashier_name,
    saleStatus: stored.saleStatus,
    items: normalizedItems,
    totalUsd: d.total_usd,
    paymentMethod: d.payment_method,
    paymentDetails: d.payment_details,
    amountPaidUsd: d.amount_paid_usd,
    amountPaidKhr: d.amount_paid_khr,
    changeUsd: d.change_usd,
    changeKhr: d.change_khr,
    isDelivery: d.is_delivery,
    deliveryContactName: d.delivery_contact_name,
    deliveryContactPhone: d.delivery_contact_phone,
    deliveryFeeUsd: d.delivery_fee_usd,
    deliveryActualCostUsd: d.delivery_actual_cost_usd,
    customerSnapshot: effectiveImportedCustomerId || hasImportedCustomerName ? {
      id: effectiveImportedCustomerId,
      name: effectiveImportedCustomerName,
    } : null,
    // A matched imported customer does not prove whether membership existed
    // at the historical sale. Preserve unknown unless the reviewed row itself
    // carries membership evidence; never copy a mutable current profile.
    membershipSnapshot: hasImportedMembershipEvidence ? {
      number: importedMembershipNumber || null,
      discountUsd: importedMembershipDiscountUsd,
      discountKhr: importedMembershipDiscountKhr,
      pointsRedeemed: importedMembershipPoints,
    } : effectiveImportedCustomerId ? undefined : null,
  })
  const creationSnapshotJson = buildCreationSnapshotFor(receiptNumber)

  const common = {
    job_id: jobId,
    group_key: groupKey,
    row_number: rowNumber,
    client_request_id: clientRequestId,
    batch_refs_json: batchRefsJson,
    branch_id: saleHeaderBranchId,
    customer_id: effectiveImportedCustomerId,
    delivery_contact_id: d.delivery_contact_id ?? null,
    customer_match_basis: customerMatchBasis,
    customer_match_key: customerMatchKey,
    customer_match_name_snapshot: d.customer_match_name_snapshot ?? null,
    customer_match_phone_snapshot: d.customer_match_phone_snapshot ?? null,
    customer_match_phone_normalized_snapshot: d.customer_match_phone_normalized_snapshot ?? null,
    ...(redirected ? { branch_redirect_guards_json: JSON.stringify([{ addressed: redirectedFrom, effect: saleHeaderBranchId, sells: 1 }]) } : {}),
  }
  const currentCustomerReferenceGuard = effectiveImportedCustomerId == null
    ? '1=1'
    : `EXISTS(
        SELECT 1 FROM customers matched
        WHERE matched.id=@customer_id
          AND COALESCE(matched.is_anonymous,0)=0
          AND matched.name IS @customer_match_name_snapshot
          AND matched.phone IS @customer_match_phone_snapshot
          AND matched.phone_normalized IS @customer_match_phone_normalized_snapshot
      ) AND CASE @customer_match_basis
        WHEN 'phone' THEN (
          SELECT COUNT(*) FROM customers candidate
          WHERE COALESCE(candidate.is_anonymous,0)=0
            AND ${currentCustomerPhoneKeySql('candidate.phone')}=@customer_match_key
        )=1
        WHEN 'name' THEN (
          SELECT COUNT(*) FROM customers candidate
          WHERE lower(trim(COALESCE(candidate.name,'')))=@customer_match_key
        )=1
        ELSE 0
      END`
  // The driver the row matched at preview must still exist when the batch commits (a delete in between would leave the sale pointing at a missing id).
  const currentDeliveryContactGuard = d.delivery_contact_id == null ? '1=1' : 'EXISTS(SELECT 1 FROM delivery_contacts WHERE id=@delivery_contact_id)'
  const currentHistoricalReferencesGuard = `(${currentImportReferencesGuard}) AND (${currentCustomerReferenceGuard}) AND (${currentDeliveryContactGuard})${redirected ? ` AND (${branchEffectGuardPredicate('@branch_redirect_guards_json')})` : ''}`
  const writeGuard = `(${pendingGuard}) AND (${currentHistoricalReferencesGuard})`
  // In-transaction receipt uniqueness, on the FIRST statement so every
  // attempt evaluates it -- even over a pre-existing 'pending' row that the
  // INSERT OR IGNORE would otherwise skip past. A taken number aborts the
  // whole batch (the json_extract idiom the POS guards use); the retry loop
  // below attributes the abort by re-probing the number, never by message.
  // The row's OWN sale is excluded: lib/db.ts re-sends a committed batch
  // whose acknowledgement was lost, and that re-send must stay a no-op.
  const suppliedElsewhere = `EXISTS (SELECT 1 FROM sales WHERE receipt_number = @supplied_receipt AND client_request_id IS NOT @client_request_id)
      OR EXISTS (SELECT 1 FROM sales WHERE legacy_receipt_number = @supplied_receipt AND client_request_id IS NOT @client_request_id)`
  const receiptFreeGuard = `CASE WHEN NOT EXISTS (
      SELECT 1 FROM sales WHERE receipt_number = @receipt_number
        AND client_request_id IS NOT @client_request_id
    ) AND NOT (${suppliedElsewhere}) THEN 1 ELSE json_extract('receipt_number_conflict', '$') END`
  const pendingRowParams: Record<string, unknown> = { ...common, receipt_number: receiptNumber, supplied_receipt: suppliedReceipt || null }
  const statements: Array<{ sql: string; params: Record<string, unknown> }> = [{
    sql: `INSERT OR IGNORE INTO import_sales_commits (job_id, group_key, row_number, status)
          SELECT @job_id, @group_key, @row_number, 'pending'
          WHERE (${receiptFreeGuard}) AND ${currentHistoricalReferencesGuard}`,
    params: pendingRowParams,
  }, {
    sql: `INSERT INTO sales (
            receipt_number, cashier_id, cashier_name, branch_id, branch_name,
            customer_id, customer_name, customer_phone, customer_address,
            payment_method, payment_currency, exchange_rate, notes,
            subtotal_usd, subtotal_khr, discount_usd, discount_khr, tax_usd, tax_khr,
            total_usd, total_khr, amount_paid_usd, amount_paid_khr, change_usd, change_khr,
            membership_discount_usd, membership_discount_khr, membership_points_redeemed,
            is_delivery, delivery_contact_id, delivery_contact_name, delivery_contact_phone,
            delivery_contact_address, delivery_fee_usd, delivery_fee_khr, delivery_fee_paid_by,
            delivery_actual_cost_usd, delivery_actual_cost_khr,
            loyalty_accrual, sale_status, items, created_at, client_request_id,
            legacy_receipt_number, creation_snapshot_json,
            stock_skipped, stock_skipped_at, stock_skipped_by_name, return_state, delivery_pending
          )
          SELECT
            @receipt_number, @cashier_id, @cashier_name, @branch_id, @branch_name,
            @customer_id, @customer_name, @customer_phone, @customer_address,
            @payment_method, @payment_currency, @exchange_rate, @notes,
            @subtotal_usd, @subtotal_khr, @discount_usd, @discount_khr, @tax_usd, @tax_khr,
            @total_usd, @total_khr, @amount_paid_usd, @amount_paid_khr, @change_usd, @change_khr,
            @membership_discount_usd, @membership_discount_khr, @membership_points_redeemed,
            @is_delivery, @delivery_contact_id, @delivery_contact_name, @delivery_contact_phone,
            @delivery_contact_address, @delivery_fee_usd, @delivery_fee_khr, @delivery_fee_paid_by,
            @delivery_actual_cost_usd, @delivery_actual_cost_khr,
            ${loyaltyAccrualSql('@loyalty_accrual')}, @sale_status, @items_json, @created_at, @client_request_id,
            @legacy_receipt_number, @creation_snapshot_json,
            1, @stock_skipped_at, @stock_skipped_by_name, @return_state, @delivery_pending
          WHERE ${writeGuard}`,
    // RET-B F4 / LH-2 (5 Oct 2026): an imported sale never took units off the
    // shelf (the real-world sale did, long before the file existed, and the
    // stock count already reflects it -- see importEngine.ts). It is born
    // outside the stock ledger with S4-2's sticky stock_skipped flag, so a
    // later cancel, un-cancel or amendment moves zero instead of handing
    // back units that were never deducted. The return-status restock below
    // is a separate, real event (goods came back) and is unaffected.
    // Imported sales default to NOT earning loyalty points -- the balance is
    // computed by summing sales, so migrated old-system receipts would
    // otherwise inflate every matched customer's balance (migration 0061).
    // The operator can opt a specific import INTO accrual on the review
    // screen (input.accrueLoyalty), keeping the choice in their hands.
    params: {
      ...common,
      ...d,
      sale_status: stored.saleStatus,
      return_state: stored.returnState,
      delivery_pending: stored.deliveryPending ? 1 : 0,
      customer_id: effectiveImportedCustomerId,
      customer_name: effectiveImportedCustomerName,
      customer_phone: effectiveImportedCustomerPhone,
      customer_address: effectiveImportedCustomerAddress,
      membership_discount_usd: importedCustomerIsAnonymous ? 0 : importedMembershipDiscountUsd,
      membership_discount_khr: importedCustomerIsAnonymous ? 0 : importedMembershipDiscountKhr,
      membership_points_redeemed: importedCustomerIsAnonymous ? 0 : importedMembershipPoints,
      branch_id: saleHeaderBranchId,
      branch_name: saleBranch.name,
      receipt_number: receiptNumber,
      legacy_receipt_number: legacyReceiptNumber,
      loyalty_accrual: input.accrueLoyalty ? 1 : 0,
      items_json: JSON.stringify(normalizedItems),
      created_at: createdAt,
      creation_snapshot_json: creationSnapshotJson,
      stock_skipped_at: input.nowIso,
      stock_skipped_by_name: actorSnapshot(input.actor),
    },
  }]
  const saleInsertParams = statements[1].params
  const returnReasonFor = (reasonReceiptNumber: string) =>
    `Imported as ${d.sale_status} (receipt ${reasonReceiptNumber}${legacyReceiptNumber ? `, source ${legacyReceiptNumber}` : ''})`
  const returnStockParams: Array<Record<string, unknown>> = []

  const isReturnGroup = stored.returnState !== null
  for (const item of normalizedItems) {
    statements.push({
      sql: `INSERT INTO sale_items (
              sale_id, product_id, product_name, sku, quantity,
              applied_price_usd, applied_price_khr, total_usd, total_khr,
              cost_price_usd, cost_price_khr, base_price_usd, base_price_khr,
              product_discount_type, product_discount_label, product_discount_usd, product_discount_khr,
              manual_discount_type, manual_discount_value, manual_discount_usd, manual_discount_khr,
              branch_id, batch_id, batch_label, batch_expiry_date, returned_quantity
            )
            SELECT (SELECT id FROM sales WHERE client_request_id = @client_request_id AND client_request_id <> ''),
              @product_id, @product_name, @sku, @quantity,
              @applied_price_usd, @applied_price_khr, @total_usd, @total_khr,
              @cost_price_usd, @cost_price_khr, @base_price_usd, @base_price_khr,
              @product_discount_type, @product_discount_label, @product_discount_usd, @product_discount_khr,
              @manual_discount_type, @manual_discount_value, @manual_discount_usd, @manual_discount_khr,
              @branch_id, @batch_id, @batch_label, @batch_expiry_date, @returned_quantity
            WHERE ${writeGuard}`,
      params: { ...common, ...item, branch_id: saleHeaderBranchId },
    })

    const returnedQuantity = Number(item.returned_quantity) || 0
    if (!isReturnGroup || returnedQuantity <= 0) continue
    const stockParams: Record<string, unknown> = {
      ...common,
      ...item,
      returned_quantity: returnedQuantity,
      updated_at: input.nowIso,
      reason: returnReasonFor(receiptNumber),
    }
    // The same object the receipt-race retry rewrites the reason on, so the label rides on it rather than a copy.
    if (redirected) stockParams.addressed_branch_name = addressedBranchName
    returnStockParams.push(stockParams)
    const activeGuard = productStockGuardStatement([Number(item.product_id)], 'active')
    statements.unshift({ sql: activeGuard.sql.replace('AND p.is_active IS NOT 1', `AND p.is_active IS NOT 1 AND ${writeGuard}`),
      params: { ...activeGuard.params, ...common } })
    statements.push({
      sql: `UPDATE products SET stock_quantity = stock_quantity + @returned_quantity, updated_at = @updated_at
            WHERE id = @product_id AND ${writeGuard}`,
      params: stockParams,
    })
    if (item.branch_id) {
      statements.push({
        sql: `INSERT INTO branch_stock (product_id, branch_id, quantity)
              SELECT @product_id, @branch_id, @returned_quantity WHERE ${writeGuard}
              ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = branch_stock.quantity + excluded.quantity`,
        params: stockParams,
      })
      if (item.batch_id) {
        statements.push({
          sql: `INSERT INTO branch_batch_stock (batch_id, branch_id, quantity)
                SELECT @batch_id, @branch_id, @returned_quantity WHERE ${writeGuard}
                ON CONFLICT(batch_id, branch_id) DO UPDATE SET
                  quantity = branch_batch_stock.quantity + excluded.quantity,
                  updated_at = CURRENT_TIMESTAMP`,
          params: stockParams,
        })
      }
    }
    statements.push({
      // 0084: the historical line's recorded lot (when it had one) is the
      // lot the restock above bumped -- stamp it; NULL otherwise.
      sql: `INSERT INTO inventory_movements
              (product_id, product_name, branch_id${redirected ? ', addressed_branch_name' : ''}, movement_type, quantity,
               unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, created_at, batch_id)
            SELECT @product_id, @product_name, @branch_id${redirected ? ', @addressed_branch_name' : ''}, 'return', @returned_quantity,
              @cost_price_usd, @cost_price_khr, ROUND(@cost_price_usd * @returned_quantity, 4), ROUND(@cost_price_khr * @returned_quantity, 4),
              @reason, @updated_at, @batch_id
            WHERE ${writeGuard}`,
      params: stockParams,
    })
  }

  statements.push({
    sql: `UPDATE import_sales_commits SET status = 'applied', applied_at = CURRENT_TIMESTAMP
          WHERE job_id = @job_id AND group_key = @group_key AND status = 'pending'
            AND ${currentHistoricalReferencesGuard}`,
    params: common,
  })
  // Receipt-race retry. A failed batch rolled back completely, so re-running
  // it with a fresh number re-evaluates every guard from scratch. Retry ONLY
  // when the failure is attributable to the receipt number: this row's sale
  // is absent and another sale now holds the number. Anything else is
  // rethrown unchanged.
  for (let attempt = 0; ; attempt++) {
    try {
      await executeStockTransaction(db, statements, 'retry')
      break
    } catch (batchError) {
      const activeGuard = productStockGuardError(batchError)
      if (activeGuard) throw activeGuard
      const ownSale = await db.prepare(`SELECT 1 AS hit FROM sales
        WHERE client_request_id = @client_request_id AND client_request_id <> '' LIMIT 1`)
        .get({ client_request_id: clientRequestId })
      if (!ownSale && suppliedReceipt && (await db.prepare(`SELECT (${suppliedElsewhere}) AS hit`).get<{ hit: number }>({ supplied_receipt: suppliedReceipt, client_request_id: clientRequestId }))?.hit) {
        throw new Error(salesReceiptArrived(suppliedReceipt))
      }
      if (ownSale || !(await receiptNumberTaken(receiptNumber))) throw batchError
      if (attempt >= RECEIPT_NUMBER_RETRY_LIMIT) {
        throw new Error(`Sale on row ${rowNumber} lost its receipt number ${receiptNumber} to another sale saved at the same moment; nothing was written for this row. Apply the import again.`)
      }
      receiptNumber = await mintReceiptNumber()
      pendingRowParams.receipt_number = receiptNumber
      saleInsertParams.receipt_number = receiptNumber
      saleInsertParams.creation_snapshot_json = buildCreationSnapshotFor(receiptNumber)
      for (const params of returnStockParams) params.reason = returnReasonFor(receiptNumber)
    }
  }

  const committed = await db.prepare(`
    SELECT status FROM import_sales_commits WHERE job_id = @job_id AND group_key = @group_key
  `).get<{ status: string }>({ job_id: jobId, group_key: groupKey })
  if (committed?.status !== 'applied' && d.delivery_contact_id != null
    && !(await db.prepare('SELECT 1 AS hit FROM delivery_contacts WHERE id = @id').get({ id: d.delivery_contact_id }))) {
    throw new Error(`Sale on row ${rowNumber} names a delivery person who no longer exists; nothing was written for this row. Preview the import again and apply it.`)
  }
  if (committed?.status !== 'applied') throw new Error('Historical sale did not commit because its Shop branch or received-date reference changed before the atomic write')
  return { alreadyApplied: false, clientRequestId }
}
