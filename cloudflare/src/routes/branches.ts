import { executeStockTransaction, StockTransactionUnavailableError, StockTransactionOutcomeUnknownError } from '../lib/stockTransaction'
import { Hono } from 'hono'
import { acquisitionCostResponses } from '../lib/acquisitionCostAccess'
import { getDb } from '../lib/db'
import { assertProductsActive, stockVisibleProductSql } from '../lib/productStockGuard'
import { ordinaryBusinessMaintenanceGuard } from '../lib/businessMaintenanceGuard'

// Positive answers only: a missing schema is re-probed on the next call, a
// present one stays present for the isolate (migrations only add).
const OPERATION_WRITE_SCHEMA: readonly SchemaObject[] = [
  { kind: 'table', name: 'fee_operation_receipts' },
  { kind: 'trigger', name: 'transfer_receipts_require_provenance_insert' },
]
let operationWritesAvailable = false

/** Fail closed until the complete additive release schema is available. */
async function operationWritesReady(db: ReturnType<typeof getDb>): Promise<boolean> {
  if (operationWritesAvailable) return true
  try {
    operationWritesAvailable = await schemaObjectsPresent(db, OPERATION_WRITE_SCHEMA)
    return operationWritesAvailable
  } catch {
    return false
  }
}
import { buildInClause, chunkForBinding } from '../lib/sqlBinding'
import type { D1Compat } from '../lib/db'
import { INTRA_FAMILY_NAME_BARCODE_SQL, paginateProductFamilies } from '../lib/familyPagination'
import { getFamilyStockStats } from '../lib/familyStockStats'
import { readSwitch } from '../lib/readSwitches'
import { loadLowStockConfig, lowStockThresholdSql, type LowStockConfig } from '../lib/lowStockSettings'
import { requireAuth, type SessionUser } from '../lib/auth'
import { getActionTier } from '../lib/permissions'
import { maybeQueueForReview } from '../lib/reviewGate'
import { broadcast } from '../durable-objects/broadcastHub'
import { bumpVersion } from '../lib/cache'
import { audit, buildAuditStatement } from '../lib/audit'
import { formatTransferTelegramLines, sendTelegramEvent } from '../lib/telegram'
import { assertUpdatedAtMatch, getExpectedUpdatedAt, writeConflictResponse, WriteConflictError } from '../lib/conflictControl'
import { findIdentityMatch, findIdentityMatches, type ProductIdentityRow } from '../lib/productIdentity'
import { branchEditHistory, branchUpdateStatements, branchEditEtag, assertBranchEditEtag, branchExpectedStateJson, BranchEditConflictError, isBranchEditGuardError } from '../lib/branchWrites'
import {
  CANONICAL_BRANCH_CONFIGURATION_CODE,
  CANONICAL_BRANCH_CONFIGURATION_ERROR,
  CANONICAL_BRANCH_IDENTITY_CODE,
  CANONICAL_BRANCH_IDENTITY_ERROR,
  CANONICAL_TRANSFER_BRANCHES_SQL,
  CanonicalBranchConfigurationError,
  CanonicalBranchIdentityError,
  isCanonicalTransferSelection,
  prepareCanonicalBranchUpdate,
  resolveCanonicalTransferPair,
  type CanonicalTransferBranchRow,
  type CanonicalTransferPair,
  type BranchIdentitySnapshot,
} from '../lib/canonicalBranchIdentity'
// Transfers run in either direction between Shop and Warehouse. The exact
// opposite-role rule lives with the canonical branch roles rather than being
// restated at each call site.
import { TRANSFER_DIRECTION_ERROR, transferDirectionError } from '../lib/branchRoleGuards'
import { buildFamilyRelevanceOrderSql, buildProductSearchQuery, parseRankedIds } from '../lib/productSearchQuery'
import type { Env } from '../index'
import { actorSnapshot } from '../lib/actorSnapshot'
import { planTransferOperation, transferRefusal } from '../lib/transferOperation'
import { findTransferReceipt, normalizeTransferRequestId, transferReceiptResponse, transferRequestDigest, type TransferReceiptRow } from '../lib/transferOperationReceipt'
import { schemaObjectsPresent, type SchemaObject } from '../lib/schemaObjectProbe'

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function getDefaultBranch(db: D1Compat) {
  return db.prepare(`SELECT id, name FROM branches WHERE is_active = 1 ORDER BY is_default DESC, id ASC LIMIT 1`).get<{ id: number; name: string }>()
}

// Stock-integrity preview token. Branch placement is deliberately NOT part of
// the definition of an error: positive stock in any active branch is valid
// after a transfer/receive. The integrity invariant is instead:
//   1) an active product with stock must have at least one branch_stock row;
//   2) products.stock_quantity must equal the sum of ALL branch_stock rows.
// The token hashes the exact inconsistent rows, so a repair cannot apply to a
// different stock state than the one the caller reviewed.
type StockIntegrityIssue = {
  product_id: number
  product_name: string
  stored_quantity: number
  branch_quantity: number
  branch_rows: number
  issue_type: 'missing_branch_stock' | 'total_mismatch'
}

async function buildStockIntegrityPreview(rows: StockIntegrityIssue[], defaultBranchId: number | null) {
  const payloadRows = rows.map((r) => [r.product_id, r.issue_type, r.stored_quantity, r.branch_quantity, r.branch_rows])
  let totalAbsoluteDifference = 0
  for (const row of rows) totalAbsoluteDifference += Math.abs(Number(row.stored_quantity || 0) - Number(row.branch_quantity || 0))
  const previewToken = await sha256Hex(`${defaultBranchId ?? 'none'}:${JSON.stringify(payloadRows)}`)
  return { previewToken, totalAbsoluteDifference }
}

async function readStockIntegrityIssues(db: D1Compat): Promise<StockIntegrityIssue[]> {
  const rows = await db.prepare(`
    SELECT p.id AS product_id, p.name AS product_name,
           COALESCE(p.stock_quantity, 0) AS stored_quantity,
           COALESCE(SUM(bs.quantity), 0) AS branch_quantity,
           COUNT(bs.id) AS branch_rows
    FROM products p
    LEFT JOIN branch_stock bs ON bs.product_id = p.id
    WHERE ${stockVisibleProductSql()}
    GROUP BY p.id, p.name, p.stock_quantity
    HAVING (COUNT(bs.id) = 0 AND ABS(COALESCE(p.stock_quantity, 0)) > 0.000001)
        OR (COUNT(bs.id) > 0 AND ABS(COALESCE(p.stock_quantity, 0) - COALESCE(SUM(bs.quantity), 0)) > 0.000001)
    ORDER BY p.name COLLATE NOCASE ASC, p.id ASC
  `).all<{ product_id: number; product_name: string; stored_quantity: number; branch_quantity: number; branch_rows: number }>()
  return rows.map((row) => ({
    ...row,
    stored_quantity: Number(row.stored_quantity) || 0,
    branch_quantity: Number(row.branch_quantity) || 0,
    branch_rows: Number(row.branch_rows) || 0,
    issue_type: Number(row.branch_rows) > 0 ? 'total_mismatch' : 'missing_branch_stock',
  }))
}

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()
app.use('*', requireAuth)
app.use('*', acquisitionCostResponses)

type BranchInput = {
  name?: string
  location?: string
  phone?: string
  manager?: string
  notes?: string
  is_default?: unknown
  is_active?: unknown
}

app.get('/', async (c) => {
  const db = getDb(c.env)
  const branches = await db.prepare('SELECT * FROM branches ORDER BY is_default DESC, name').all<BranchIdentitySnapshot>()
  return c.json(await Promise.all(branches.map(async branch => ({ ...branch, edit_etag: await branchEditEtag(branch) }))))
})

// GET /api/branches/summary -- was returning an ARRAY of per-branch rows
// with fields (stock_quantity, product_count) that don't match anything the
// frontend reads. Branches.tsx (and the dashboard) read a single aggregate
// OBJECT with { branch_count, total_products, in_stock, low_stock,
// out_of_stock, stock_value_usd }, matching backend/src/businessMetrics.js's
// getStockMetrics() + branch_count. Because an array has none of those
// properties, every stat tile except ones with a `|| 0` fallback rendered
// blank/undefined instead of a real number. Ported to return the same
// aggregate shape, computed here against the flat branch_stock table (this
// codebase has not yet adopted the batch-stock tables used by
// backend/src/businessMetrics.js -- see the backend-port checkpoint).
app.get('/summary', async (c) => {
  // Read-only -- tier-aware (Review Required can view, per the Branch
  // section's spec: "the user can only view + submit"). Was the strict
  // hasPermission() boolean, which would have 403'd a Review Required
  // user out of a plain read, same class of bug Parts 152-156 already
  // fixed for products/inventory/returns/contacts/library.
  if (getActionTier(c.get('user'), 'branches', 'view') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const db = getDb(c.env)
  // This is an org-wide summary (no branchId param -- getBranchSummary() on
  // the frontend never sends one), so it must count each product once, not
  // once per branch it's stocked in. It previously did
  // `LEFT JOIN branch_stock bs ON bs.product_id = p.id` with no branch
  // scoping at all: a product carried in 3 branches has 3 branch_stock
  // rows, so that join fanned out into 3 result rows for one product --
  // COUNT(*) overcounted total_products, and a product that was e.g.
  // in-stock in one branch and out-of-stock in another got counted into
  // *both* buckets simultaneously (each fanned-out row evaluated the
  // CASE/SUM independently). That's the "branch stats look mixed"
  // behavior. Fixed by summing p.stock_quantity -- the product's own
  // denormalized total-across-all-branches column -- exactly the same
  // pattern routes/inventory.ts's GET /stats already uses for its
  // unscoped (no branchId) case, so this stays consistent with the one
  // other place in the app that computes the same kind of aggregate.
  // Family-aware (see familyStockStats.ts), same reasoning as
  // routes/inventory.ts's /stats and /bootstrap and compat.ts's dashboard
  // summary: a flat COUNT(*) here counted every variant row (and
  // group-header placeholder rows) individually, overcounting vs. the
  // family-grouped pagination total Products/Inventory's listings show.
  const familyStats = await getFamilyStockStats({
    db,
    lowStock: await loadLowStockConfig(c.env),
    joinSql: '',
    whereSql: `WHERE ${stockVisibleProductSql()}`,
    params: {},
    qtyExpr: 'COALESCE(p.stock_quantity, 0)',
  })
  const branchCount = await db.prepare('SELECT COUNT(*) AS count FROM branches WHERE is_active = 1').get<{ count: number }>()
  return c.json({
    total_products: familyStats.total_products,
    in_stock: familyStats.in_stock,
    healthy: familyStats.healthy,
    low_stock: familyStats.low_stock,
    out_of_stock: familyStats.out_of_stock,
    stock_value_usd: familyStats.stock_value_usd,
    stock_value_unknown_products: familyStats.stock_value_unknown_products,
    stock_value_unknown_quantity: familyStats.stock_value_unknown_quantity,
    branch_count: Number(branchCount?.count || 0),
  })
})

// GET /api/branches/stock-integrity -- checks objective stock invariants.
// IMPORTANT: stock in a non-default branch is legitimate and is never an
// integrity issue. Earlier code treated every such row as "misplaced" and
// could move valid transferred/received inventory back to Main.
app.get('/stock-integrity', async (c) => {
  if (getActionTier(c.get('user'), 'branches', 'view') === 'none') {
    return c.json({ success: false, error: 'No permission', code: 'forbidden', permission: 'branches' }, 403)
  }
  const db = getDb(c.env)
  const defaultBranch = await getDefaultBranch(db)
  const issues = await readStockIntegrityIssues(db)
  const preview = await buildStockIntegrityPreview(issues, defaultBranch?.id ?? null)
  const missingBranchRows = issues.filter((row) => row.issue_type === 'missing_branch_stock').length
  const totalMismatches = issues.length - missingBranchRows
  return c.json({
    success: true,
    defaultBranch: defaultBranch || null,
    issues,
    summary: {
      issueRows: issues.length,
      missingBranchRows,
      totalMismatches,
      totalAbsoluteDifference: preview.totalAbsoluteDifference,
    },
    preview_token: preview.previewToken,
  })
})

// POST /api/branches/stock-integrity/repair -- repairs only the objective
// invariants above. It NEVER relocates stock between existing branches. For a
// legacy active product that has stock_quantity but no branch_stock row at
// all, the quantity is preserved by assigning that otherwise-unplaced stock
// to the current default branch (the same invariant used by coreDataInvariants).
// Existing branch allocations are left untouched; only the product's
// denormalized total is reconciled to their sum.
app.post('/stock-integrity/repair', async (c) => {
  const user = c.get('user')
  const tier = getActionTier(user, 'branches', 'repair_stock')
  if (tier === 'none') {
    return c.json({ success: false, error: 'No permission', code: 'forbidden', permission: 'branches' }, 403)
  }
  if (tier === 'review') {
    return c.json({ success: false, error: 'Repairing stock integrity requires Full Access to Branches -- Review support for this action is not built.', code: 'forbidden', permission: 'branches' }, 403)
  }

  const db = getDb(c.env)
  const defaultBranch = await getDefaultBranch(db)
  const issues = await readStockIntegrityIssues(db)
  const preview = await buildStockIntegrityPreview(issues, defaultBranch?.id ?? null)
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  if (!body?.confirm || body?.preview_token !== preview.previewToken) {
    return c.json({ success: false, error: 'Run stock integrity check first, then confirm the matching preview token.' }, 400)
  }
  if (!issues.length) return c.json({ success: true, repairedRows: 0, productCount: 0 })
  await assertProductsActive(db, issues.map(issue => issue.product_id))

  const missingIssues = issues.filter((row) => row.issue_type === 'missing_branch_stock')
  if (missingIssues.length && !defaultBranch) {
    return c.json({ success: false, error: 'A default branch is required to place legacy stock that has no branch assignment.' }, 400)
  }

  const statements: Array<{ sql: string; params?: Record<string, unknown> }> = []
  if (missingIssues.length && defaultBranch) {
    // Scope the write to the exact product IDs represented in the confirmed
    // preview. A concurrent new legacy row must not get swept into a repair
    // the caller never reviewed. Chunking respects D1's 100-binding ceiling.
    for (const chunk of chunkForBinding(missingIssues.map((row) => row.product_id), 3)) {
      const ids = buildInClause('missingId', chunk)
      const unplaced = `FROM products p
              WHERE p.id IN (${ids.sql})
                AND p.is_active = 1
                AND ABS(COALESCE(p.stock_quantity, 0)) > 0.000001
                AND NOT EXISTS (SELECT 1 FROM branch_stock bs WHERE bs.product_id = p.id)`
      // The movement comes first: it reads which products have no branch yet. A negative total places 0 units and moves nothing.
      statements.push({
        sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,user_id,user_name,created_at)
              SELECT p.id, p.name, @branchId, (SELECT name FROM branches WHERE id = @branchId), 'adjustment', p.stock_quantity, NULL, NULL, NULL, NULL,
                'Stock placed in this branch: the product had stock and no branch', @userId, @userName, CURRENT_TIMESTAMP
              ${unplaced} AND p.stock_quantity > 0`,
        params: { ...ids.params, branchId: defaultBranch.id, userId: user?.id ?? null, userName: actorSnapshot(user) },
      }, {
        sql: `INSERT INTO branch_stock (product_id, branch_id, quantity)
              SELECT p.id, @branchId, MAX(0, COALESCE(p.stock_quantity, 0))
              ${unplaced}
              ON CONFLICT(product_id, branch_id) DO NOTHING`,
        params: { ...ids.params, branchId: defaultBranch.id },
      })
    }
  }
  // Reconcile only the exact confirmed issue IDs. This never changes
  // branch_stock quantities or branch placement; if stock changed after the
  // preview, the product total simply follows the current authoritative sum.
  for (const chunk of chunkForBinding(issues.map((row) => row.product_id))) {
    const ids = buildInClause('issueId', chunk)
    statements.push({
      sql: `UPDATE products
            SET stock_quantity = (SELECT COALESCE(SUM(bs.quantity), 0) FROM branch_stock bs WHERE bs.product_id = products.id),
                updated_at = CURRENT_TIMESTAMP
            WHERE id IN (${ids.sql})
              AND is_active = 1
              AND EXISTS (SELECT 1 FROM branch_stock bs WHERE bs.product_id = products.id)
              AND ABS(COALESCE(stock_quantity, 0) - (SELECT COALESCE(SUM(bs.quantity), 0) FROM branch_stock bs WHERE bs.product_id = products.id)) > 0.000001`,
      params: ids.params,
    })
  }
  await executeStockTransaction(db, [...statements, ordinaryBusinessMaintenanceGuard], 'retry')

  const remaining = await readStockIntegrityIssues(db)
  const repairedRows = Math.max(0, issues.length - remaining.length)
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'repair', 'branch_stock_integrity', null, {
    repairedRows,
    beforeIssues: issues.length,
    remainingIssues: remaining.length,
    preservedBranchAllocations: true,
  })
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'branches', { action: 'repair' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'update' }))
  return c.json({ success: remaining.length === 0, repairedRows, productCount: repairedRows, remainingIssues: remaining.length })
})

// NOTE: a GET /transfers/list route (transfer *history*, distinct from
// POST /transfer below which performs a transfer) used to live here too,
// added because "the transfer-history screen had nothing to load." It
// turned out to be a duplicate of GET /api/transfers in compat.ts (same
// query, same shape) -- the frontend's transfer-history screen
// (branchTransport.ts) has only ever called /api/transfers, never
// /api/branches/transfers/list, so the route here was dead on arrival.
// Removed rather than kept as a second, drifting copy of the same query.
// POST /api/branches/transfer -- moves stock from one branch to another.
// This never had a route on Cloudflare (frontend calls it from the
// inter-branch transfer screen), so every transfer attempt 404ed.
//
// Destination-side merge resolution: before writing the destination
// branch_stock row, check whether some OTHER product in the catalog is
// already the exact same real-world item (findIdentityMatch -- same
// name_key, cost, and barcode; selling price is mergeable; see productIdentity.ts).
// This is the same identity rule CSV import now uses to decide "same
// product, just needs a branch_stock row for this branch" vs. "genuinely a
// different product" (see importEngine.ts's classifyProducts fallback) --
// applied here so a transfer self-heals a name-only duplicate instead of
// perpetuating it:
//   - Exact match exists somewhere in the catalog -> the transferred units
//     land on THAT product's branch_stock at the destination branch
//     (added to whatever it already has there), not a fresh branch_stock
//     row under the product that was actually selected to transfer.
//   - Same name but different details (or no match at all) -> nothing
//     changes from before: the destination write stays on the same
//     product_id that's being transferred. A same-name-different-details
//     product is already shown grouped with it on Products/Inventory via
//     name-based display grouping (utils/productGrouping.ts on the
//     frontend, name_key on the backend) -- no data linkage is needed for
//     that, only the create-vs-merge decision above.
// The source side is never redirected -- the units are physically leaving
// the exact row selected to transfer, so its own branch_stock at the
// source branch is always what gets decremented.
//
// Batch-aware transfer (optional `batchId` in the body): a batch-tracked
// product's stock lives in branch_batch_stock, per lot, alongside the
// plain branch_stock total -- a transfer of a specific lot has to move
// both in the same atomic batch, same as routes/sales.ts's sale/return
// deduct/restore. When the destination isn't redirected by the identity
// merge above, the transferred units stay in the exact same batch row
// (product_batches doesn't change, only which branch's
// branch_batch_stock has the quantity) -- "if it matches, it's the same
// batch" is trivially true here since nothing about the lot itself
// changed. When the merge DOES redirect the destination to a different
// product_id, resolveDestinationBatch (lib/productBatches.ts) finds or
// clones the equivalent batch under that product, same lot-code/expiry-
// date matching rule receiveBatchStock already uses for "is this the same
// lot" -- see that function's comment for the full reasoning.
app.post('/transfer', async (c) => {
  const user = c.get('user')
  // getActionTier (Part 546): folds the 'branches:transfer' override in.
  const transferTier = getActionTier(user, 'branches', 'transfer')
  if (transferTier === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  // Same live-quantity-movement reasoning as stock-integrity/repair above
  // -- deliberately blocked, not queued, for Review Required.
  if (transferTier === 'review') {
    return c.json({ error: 'Transferring stock requires Full Access to Branches -- Review support for this action is not built.' }, 403)
  }
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  if (body.transfer_provenance_version !== 1) return c.json({ error: 'Refresh the app before transferring stock.', code: 'client_upgrade_required' }, 409)
  const productId = Number.parseInt(String(body.productId ?? ''), 10)
  const fromBranchId = Number.parseInt(String(body.fromBranchId ?? ''), 10)
  const toBranchId = Number.parseInt(String(body.toBranchId ?? ''), 10)
  const quantity = Number(body.quantity)
  // The operator's own reason. `reason` is what every current client sends;
  // a non-empty legacy `note` is still accepted as the reason so a cached
  // PWA build or a queued offline replay is not 400ed mid-release.
  const reason = String(body.reason ?? '').trim() || String(body.note ?? '').trim() || null
  // Optional batch/lot to transfer -- see this route's comment above for
  // why this has to move branch_batch_stock alongside the plain
  // branch_stock total, not instead of it.
  const batchId = body.batchId != null && body.batchId !== '' ? Number.parseInt(String(body.batchId), 10) : null
  const clientRequestId = normalizeTransferRequestId(body.client_request_id)

  if (!productId || !fromBranchId || !toBranchId || !Number.isFinite(quantity)) return c.json({ error: 'Missing required fields' }, 400)
  if (fromBranchId === toBranchId) return c.json({ error: 'Source and destination cannot be the same' }, 400)
  if (!(quantity > 0)) return c.json({ error: 'Transfer quantity must be greater than zero' }, 400)
  if (!clientRequestId) return c.json({ error: 'client_request_id is required for a transfer.', code: 'client_request_id_required' }, 400)
  // The same mandatory-cause rule POST /inventory/adjust enforces, on the
  // route the Branches transfer modal calls.
  // Inventory.tsx has refused a reasonless transfer in the browser since
  // Part 387; nothing behind it did, so a stale tab, a replayed offline
  // write or any direct caller could move stock with no recorded cause.
  // Checked ahead of any DB work, so no path can move stock without one.
  // The sentence is the exact English of the `transfer_reason_required`
  // pack key -- the convention branchRoleGuards' refusals already follow, and
  // exactly what a client-side mapping keys off. That mapping does not cover
  // it yet: BRANCH_RULE_MESSAGE_KEYS in frontend/src/api/branchRuleErrors.ts
  // carries only the two branch-role sentences, so a refusal that outruns the
  // UI still surfaces in English. One entry there is all Khmer needs, with no
  // Worker change -- which is the whole point of pinning the wording here.
  if (!reason) return c.json({ error: 'A transfer reason is required.' }, 400)

  const db = getDb(c.env)
  const requestJson = JSON.stringify({ version: 1, kind: 'transfer', productId, fromBranchId, toBranchId, quantity, reason, batchId })
  if (!await operationWritesReady(db)) return c.json({ error: 'An app upgrade is in progress. Please try again shortly.', code: 'release_upgrade_in_progress' }, 503)
  const requestDigest = await transferRequestDigest(requestJson)
  const previousReceipt = await findTransferReceipt(db, user.id, clientRequestId)
  if (previousReceipt) {
    if (previousReceipt.request_digest !== requestDigest || previousReceipt.request_json !== requestJson) {
      return c.json({ error: 'client_request_id was already used for different transfer data.', code: 'idempotency_conflict' }, 409)
    }
    return c.json({ ...(transferReceiptResponse(previousReceipt) as Record<string, unknown>), replayed: true })
  }
  const product = await db.prepare(`
    SELECT id, name, barcode, cost_price_usd, cost_price_khr, selling_price_usd, selling_price_khr
    FROM products WHERE id = @id
  `).get<{ id: number; name: string; barcode: string | null; cost_price_usd: number | null; cost_price_khr: number | null; selling_price_usd: number | null; selling_price_khr: number | null }>({ id: productId })
  if (!product) return c.json({ error: 'Product not found', code: 'transfer_product_missing' }, 404)
  const fromStock = await db.prepare('SELECT quantity FROM branch_stock WHERE product_id = @productId AND branch_id = @branchId').get<{ quantity: number }>({ productId, branchId: fromBranchId })
  const available = fromStock ? Number(fromStock.quantity) || 0 : 0
  if (quantity > available) return c.json({ error: 'Insufficient stock in source branch', code: 'transfer_insufficient_stock' }, 400)

  let sourceBatch: { id: number; lot_code: string | null; received_at: string | null; expiry_date: string | null; notes: string | null } | null = null
  if (batchId) {
    sourceBatch = (await db.prepare(
      `SELECT id, lot_code, received_at, expiry_date, notes FROM product_batches WHERE id = @batchId AND variant_product_id = @productId AND is_active = 1`,
    ).get<{ id: number; lot_code: string | null; received_at: string | null; expiry_date: string | null; notes: string | null }>({ batchId, productId })) ?? null
    if (!sourceBatch) return c.json({ error: 'Received date not found for this product', code: 'transfer_lot_missing' }, 404)
    const batchStock = await db.prepare(
      'SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId AND branch_id = @branchId',
    ).get<{ quantity: number }>({ batchId, branchId: fromBranchId })
    const batchAvailable = batchStock ? Number(batchStock.quantity) || 0 : 0
    if (quantity > batchAvailable) return c.json({ error: 'Insufficient stock in source branch', code: 'transfer_insufficient_stock' }, 400)
  }

  const [fromBranch, toBranch, canonicalTransferRows, mergeTarget] = await Promise.all([
    db.prepare('SELECT id, name, role FROM branches WHERE id = @id').get<{ id: number; name: string; role: string | null }>({ id: fromBranchId }),
    db.prepare('SELECT id, name, role FROM branches WHERE id = @id').get<{ id: number; name: string; role: string | null }>({ id: toBranchId }),
    db.prepare(CANONICAL_TRANSFER_BRANCHES_SQL).all<CanonicalTransferBranchRow>(),
    findIdentityMatch(db, product),
  ])
  let canonicalTransferPair: CanonicalTransferPair
  try {
    canonicalTransferPair = resolveCanonicalTransferPair(canonicalTransferRows)
  } catch (error) {
    if (error instanceof CanonicalBranchConfigurationError) {
      return c.json({ error: CANONICAL_BRANCH_CONFIGURATION_ERROR, code: CANONICAL_BRANCH_CONFIGURATION_CODE }, 409)
    }
    throw error
  }
  // Direction, on the same shared predicate the TransferModal's two selects
  // grey out with (lib/branchRoles.ts). Same-branch is rejected above; this
  // is the other half of the rule: endpoints must have opposite canonical
  // Shop/Warehouse roles in either order.
  const directionError = transferDirectionError(fromBranch, toBranch)
    || (!isCanonicalTransferSelection(canonicalTransferPair, fromBranchId, toBranchId)
      ? TRANSFER_DIRECTION_ERROR
      : null)
  if (directionError) return c.json({ error: directionError, code: 'transfer_direction_invalid' }, 400)

  const destProductId = mergeTarget?.id ?? productId
  const destProductName = mergeTarget?.name ?? product.name

  const destBatchId = sourceBatch && !mergeTarget ? sourceBatch.id : null
  const responsePayload = mergeTarget
    ? { success: true, mergedIntoProductId: destProductId, mergedIntoProductName: destProductName, destBatchId, replayed: false }
    : { success: true, destBatchId, replayed: false }
  try {
    // Planned inside the try: the planner's refusals and the batch's guards
    // answer as the same 4xx (transferRefusal), never a 500.
    const { statements } = await planTransferOperation(db, {
      user, requestId: clientRequestId, requestJson, digest: requestDigest, scope: 'branches',
      fromBranchId, toBranchId, reason,
      lines: [{ productId, destProductId, quantity, batchId }], response: responsePayload,
    })
    await executeStockTransaction(db, [...statements, ordinaryBusinessMaintenanceGuard], 'retry')
  } catch (error) {
    const retryReceipt = await findTransferReceipt(db, user.id, clientRequestId)
    if (retryReceipt) {
      if (retryReceipt.request_digest !== requestDigest || retryReceipt.request_json !== requestJson) {
        return c.json({ error: 'client_request_id was already used for different transfer data.', code: 'idempotency_conflict' }, 409)
      }
      return c.json({ ...(transferReceiptResponse(retryReceipt) as Record<string, unknown>), replayed: true })
    }
    if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError) throw error
    const refusal = transferRefusal(error)
    if (refusal) return c.json(refusal.body, refusal.status)
    throw error
  }
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'branches', { action: 'transfer' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update', id: productId }))
  if (mergeTarget) c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update', id: destProductId }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'update' }))
  // Telegram: a transfer is a stock change, so the alert carries the
  // resulting on-hand at both branches, read back after the write.
  c.executionCtx.waitUntil((async () => {
    const [fromRow, toRow, totalRow] = await Promise.all([
      db.prepare('SELECT quantity FROM branch_stock WHERE product_id = @productId AND branch_id = @branchId').get<{ quantity: number }>({ productId, branchId: fromBranchId }),
      db.prepare('SELECT quantity FROM branch_stock WHERE product_id = @productId AND branch_id = @branchId').get<{ quantity: number }>({ productId: destProductId, branchId: toBranchId }),
      db.prepare('SELECT stock_quantity FROM products WHERE id = @productId').get<{ stock_quantity: number }>({ productId: destProductId }),
    ])
    await sendTelegramEvent(c.env, {
      type: 'stock_out', heading: '🔁 Stock transferred',
      lines: formatTransferTelegramLines({
        fromBranch: fromBranch?.name || null, toBranch: toBranch?.name || null, note: reason, by: actorSnapshot(user),
        items: [{
          product: product.name, quantity, receivedDate: sourceBatch?.received_at || null, lot: sourceBatch?.lot_code || null, mergedInto: mergeTarget ? destProductName : null,
          fromOnHand: fromRow ? Number(fromRow.quantity) || 0 : null, toOnHand: toRow ? Number(toRow.quantity) || 0 : null,
          totalOnHand: totalRow ? Number(totalRow.stock_quantity) || 0 : null,
        }],
      }),
    })
  })().catch((error) => console.error('[telegram] transfer notification failed', error)))
  return c.json(transferReceiptResponse((await findTransferReceipt(db, user.id, clientRequestId))!))
})

// POST /api/branches/transfer-bulk -- same product-quantity move as
// POST /transfer above, but for many products from one source branch to
// one destination branch in a single request (multi-select branch-page
// transfer picker). Every item is matched by an existing product_id
// (there's no free-text/name-collision case here -- both sides are
// already definite product rows); the destination-side identity-merge
// resolution below is what "into group if name is same, new child row if
// details differ, add qty if everything matches" actually means for that
// case, same as /transfer.
//
// All-or-nothing: every item is validated against current stock *before*
// any write happens, then every write for every item goes into one
// db.batch() call -- D1's batch() is a real atomic transaction (see
// db.ts's batch() comment), so either the whole transfer lands or none of
// it does. No partial transfers on a mid-batch failure.
//
// Same destination-side merge resolution as the single-item /transfer
// route above (findIdentityMatches -- batched counterpart of
// findIdentityMatch, one query for every selected product instead of N):
// any item whose product is an exact identity match (name_key, cost,
// barcode) for some other product elsewhere in the catalog has its
// destination-side branch_stock, transfer_in movement, and stock_transfers
// note redirected to that other product, same as the single-item case.
// The source side is never redirected, for the same reason as /transfer.
//
// Batch-aware, same as /transfer: an item can optionally carry a batchId,
// and its branch_batch_stock moves alongside branch_stock -- same batch
// when the destination product isn't redirected, resolved/cloned via
// resolveDestinationBatch when it is.
const MAX_BULK_TRANSFER_ITEMS = 200

app.post('/transfer-bulk', async (c) => {
  const user = c.get('user')
  // getActionTier (Part 546): same 'branches:transfer' switch as /transfer.
  const bulkTransferTier = getActionTier(user, 'branches', 'transfer')
  if (bulkTransferTier === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  // Same live-quantity-movement reasoning as stock-integrity/repair and
  // /transfer above -- deliberately blocked, not queued, for Review Required.
  if (bulkTransferTier === 'review') {
    return c.json({ error: 'Transferring stock requires Full Access to Branches -- Review support for this action is not built.' }, 403)
  }
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  if (body.transfer_provenance_version !== 1) return c.json({ error: 'Refresh the app before transferring stock.', code: 'client_upgrade_required' }, 409)
  const fromBranchId = Number.parseInt(String(body.fromBranchId ?? ''), 10)
  const toBranchId = Number.parseInt(String(body.toBranchId ?? ''), 10)
  // The operator's own reason. `reason` is what every current client sends;
  // a non-empty legacy `note` is still accepted as the reason so a cached
  // PWA build or a queued offline replay is not 400ed mid-release.
  const reason = String(body.reason ?? '').trim() || String(body.note ?? '').trim() || null
  const rawItems = Array.isArray(body.items) ? body.items : []
  const clientRequestId = normalizeTransferRequestId(body.client_request_id)

  if (!fromBranchId || !toBranchId) return c.json({ error: 'Missing required fields' }, 400)
  if (fromBranchId === toBranchId) return c.json({ error: 'Source and destination cannot be the same' }, 400)
  if (!clientRequestId) return c.json({ error: 'client_request_id is required for a bulk transfer.', code: 'client_request_id_required' }, 400)
  // The same mandatory-cause rule /transfer enforces above -- one transfer
  // is not exempt from it because it carries many products.
  // Inventory.tsx has refused a reasonless transfer in the browser since
  // Part 387; nothing behind it did, so a stale tab, a replayed offline
  // write or any direct caller could move stock with no recorded cause.
  // Checked ahead of any DB work, so no path can move stock without one.
  // The sentence is the exact English of the `transfer_reason_required`
  // pack key -- the convention branchRoleGuards' refusals already follow, and
  // exactly what a client-side mapping keys off. That mapping does not cover
  // it yet: BRANCH_RULE_MESSAGE_KEYS in frontend/src/api/branchRuleErrors.ts
  // carries only the two branch-role sentences, so a refusal that outruns the
  // UI still surfaces in English. One entry there is all Khmer needs, with no
  // Worker change -- which is the whole point of pinning the wording here.
  if (!reason) return c.json({ error: 'A transfer reason is required.' }, 400)
  if (!rawItems.length) return c.json({ error: 'No products selected' }, 400)
  if (rawItems.length > MAX_BULK_TRANSFER_ITEMS) {
    return c.json({ error: `Too many products in one transfer (max ${MAX_BULK_TRANSFER_ITEMS}) -- split into more than one transfer` }, 400)
  }

  // Reject duplicate product entries outright rather than silently summing
  // or overwriting -- if the same product appears twice in one request
  // it's ambiguous which quantity was meant, so make the caller fix it.
  const seenProductIds = new Set<number>()
  const items: Array<{ productId: number; quantity: number; batchId: number | null }> = []
  for (const raw of rawItems) {
    const row = (raw ?? {}) as Record<string, unknown>
    const productId = Number.parseInt(String(row.productId ?? ''), 10)
    const quantity = Number(row.quantity)
    if (!productId || !Number.isFinite(quantity) || !(quantity > 0)) {
      return c.json({ error: 'Every selected product needs a valid quantity greater than zero' }, 400)
    }
    if (seenProductIds.has(productId)) {
      return c.json({ error: `Product ${productId} was selected more than once in the same transfer` }, 400)
    }
    seenProductIds.add(productId)
    const batchId = row.batchId != null && row.batchId !== '' ? Number.parseInt(String(row.batchId), 10) : null
    items.push({ productId, quantity, batchId })
  }

  const db = getDb(c.env)
  const requestJson = JSON.stringify({ version: 1, kind: 'transfer-bulk', fromBranchId, toBranchId, reason, items })
  if (!await operationWritesReady(db)) return c.json({ error: 'An app upgrade is in progress. Please try again shortly.', code: 'release_upgrade_in_progress' }, 503)
  const requestDigest = await transferRequestDigest(requestJson)
  const previousReceipt = await findTransferReceipt(db, user.id, clientRequestId)
  if (previousReceipt) {
    if (previousReceipt.request_digest !== requestDigest || previousReceipt.request_json !== requestJson) {
      return c.json({ error: 'client_request_id was already used for different transfer data.', code: 'idempotency_conflict' }, 409)
    }
    return c.json({ ...(transferReceiptResponse(previousReceipt) as Record<string, unknown>), replayed: true })
  }
  // A transfer can carry up to 200 lines. Every per-line lookup is one
  // statement over json_each(@ids) -- one bound parameter whatever the line
  // count -- so the Free plan's 50-calls-per-invocation limit is never a
  // function of the transfer's size.
  const productIds = items.map((item) => item.productId)
  const productIdsJson = JSON.stringify(productIds)

  const [products, stockRows, endpointBranches, canonicalTransferRows] = await Promise.all([
    db.prepare(`
      SELECT id, name, barcode, purchase_price_usd, purchase_price_khr, selling_price_usd, selling_price_khr
      FROM products WHERE id IN (SELECT value FROM json_each(@ids))
    `).all<ProductIdentityRow>({ ids: productIdsJson }),
    db.prepare(`SELECT product_id, quantity FROM branch_stock WHERE +branch_id = CAST(@branchId AS INTEGER) AND product_id IN (SELECT value FROM json_each(@ids))`)
      .all<{ product_id: number; quantity: number }>({ ids: productIdsJson, branchId: fromBranchId }),
    db.prepare('SELECT id, name, role FROM branches WHERE id IN (@from, @to)').all<{ id: number; name: string; role: string | null }>({ from: fromBranchId, to: toBranchId }),
    db.prepare(CANONICAL_TRANSFER_BRANCHES_SQL).all<CanonicalTransferBranchRow>(),
  ])
  const fromBranch = endpointBranches.find((branch) => Number(branch.id) === fromBranchId)
  const toBranch = endpointBranches.find((branch) => Number(branch.id) === toBranchId)

  let canonicalTransferPair: CanonicalTransferPair
  try {
    canonicalTransferPair = resolveCanonicalTransferPair(canonicalTransferRows)
  } catch (error) {
    if (error instanceof CanonicalBranchConfigurationError) {
      return c.json({ error: CANONICAL_BRANCH_CONFIGURATION_ERROR, code: CANONICAL_BRANCH_CONFIGURATION_CODE }, 409)
    }
    throw error
  }

  const bulkDirectionError = transferDirectionError(fromBranch, toBranch)
    || (!isCanonicalTransferSelection(canonicalTransferPair, fromBranchId, toBranchId)
      ? TRANSFER_DIRECTION_ERROR
      : null)
  if (bulkDirectionError) return c.json({ error: bulkDirectionError, code: 'transfer_direction_invalid' }, 400)

  const productById = new Map(products.map((product) => [product.id, product]))
  const stockByProductId = new Map(stockRows.map((row) => [row.product_id, Number(row.quantity) || 0]))

  const missing = items.filter((item) => !productById.has(item.productId))
  if (missing.length) {
    return c.json({ error: 'One or more selected products no longer exist', productIds: missing.map((item) => item.productId), code: 'transfer_product_missing' }, 404)
  }

  const insufficient = items
    .map((item) => ({ ...item, available: stockByProductId.get(item.productId) || 0 }))
    .filter((item) => item.quantity > item.available)
  if (insufficient.length) {
    // The frontend's apiFetch only surfaces the top-level `error` string on
    // a thrown error (see createApiError in http.ts) -- the structured
    // `items` array below is kept for any future caller that wants it, but
    // the message itself has to be self-contained for the notify() the
    // transfer modal shows today.
    const detail = insufficient
      .map((item) => `${productById.get(item.productId)?.name || `#${item.productId}`} (need ${item.quantity}, have ${item.available})`)
      .join(', ')
    return c.json({
      error: `Insufficient stock for: ${detail}`,
      code: 'transfer_insufficient_stock',
      items: insufficient.map((item) => ({
        productId: item.productId,
        productName: productById.get(item.productId)?.name || null,
        requested: item.quantity,
        available: item.available,
      })),
    }, 400)
  }

  const mergeTargets = await findIdentityMatches(db, products)

  const batchItems = items.filter((item): item is typeof item & { batchId: number } => item.batchId != null)
  const batchById = new Map<number, { id: number; lot_code: string | null; received_at: string | null; expiry_date: string | null; notes: string | null }>()
  if (batchItems.length) {
    const batchIds = [...new Set(batchItems.map((item) => item.batchId))]
    const batchIdsJson = JSON.stringify(batchIds)
    const [batchRows, batchStockRows] = await Promise.all([
      db.prepare(`SELECT id, variant_product_id, lot_code, received_at, expiry_date, notes FROM product_batches WHERE id IN (SELECT value FROM json_each(@ids)) AND is_active = 1`)
        .all<{ id: number; variant_product_id: number; lot_code: string | null; received_at: string | null; expiry_date: string | null; notes: string | null }>({ ids: batchIdsJson }),
      db.prepare(`SELECT batch_id, quantity FROM branch_batch_stock WHERE branch_id = @branchId AND batch_id IN (SELECT value FROM json_each(@ids))`)
        .all<{ batch_id: number; quantity: number }>({ ids: batchIdsJson, branchId: fromBranchId }),
    ])
    const batchRowById = new Map(batchRows.map((row) => [row.id, row]))
    const batchStockById = new Map(batchStockRows.map((row) => [row.batch_id, Number(row.quantity) || 0]))
    for (const item of batchItems) {
      const batchRow = batchRowById.get(item.batchId)
      if (!batchRow || batchRow.variant_product_id !== item.productId) {
        return c.json({ error: `Received date not found for product ${productById.get(item.productId)?.name || `#${item.productId}`}`, code: 'transfer_lot_missing' }, 404)
      }
      const batchAvailable = batchStockById.get(item.batchId) || 0
      if (item.quantity > batchAvailable) {
        return c.json({ error: `Insufficient stock for ${productById.get(item.productId)?.name || `#${item.productId}`} (need ${item.quantity}, have ${batchAvailable})`, code: 'transfer_insufficient_stock' }, 400)
      }
      batchById.set(item.batchId, { id: batchRow.id, lot_code: batchRow.lot_code, received_at: batchRow.received_at, expiry_date: batchRow.expiry_date, notes: batchRow.notes })
    }
  }

  const merges = items.flatMap(item => {
    const target = mergeTargets.get(item.productId)
    return target ? [{ productId: item.productId, productName: productById.get(item.productId)?.name || null, mergedIntoProductId: target.id, mergedIntoProductName: target.name }] : []
  })
  const responsePayload = { success: true, transferredCount: items.length, merges, replayed: false }
  const receivedDateByItemIndex = new Map<number, string | null>()
  const lotCodeByItemIndex = new Map<number, string | null>()
  for (const [index, item] of items.entries()) {
    const lot = item.batchId == null ? null : batchById.get(item.batchId)
    if (lot) { receivedDateByItemIndex.set(index, lot.received_at); lotCodeByItemIndex.set(index, lot.lot_code) }
  }
  const lines = items.map(item => ({ ...item, destProductId: mergeTargets.get(item.productId)?.id ?? item.productId }))
  // Read back inside the same atomic batch, after its writes: the committed
  // receipt and each line's resulting on-hand for the Telegram notice. One
  // call for any line count; reading them afterwards cost 3 calls per line
  // and, past 11 lines, pushed the request over the Free plan's 50-call
  // limit after the stock had already moved.
  let onHandRows: Array<{ from_on_hand: number | null; to_on_hand: number | null; total_on_hand: number | null }> = []
  let committedReceipt: TransferReceiptRow | undefined
  try {
    // Planned inside the try, as in /transfer: every refusal is a 4xx.
    const { statements, operationId } = await planTransferOperation(db, {
      user, requestId: clientRequestId, requestJson, digest: requestDigest, scope: 'branches',
      fromBranchId, toBranchId, reason, lines, response: responsePayload,
    })
    const readBack = [{
      sql: `SELECT
          (SELECT COALESCE(quantity, 0) FROM branch_stock WHERE product_id = json_extract(j.value, '$[0]') AND branch_id = @from) AS from_on_hand,
          (SELECT COALESCE(quantity, 0) FROM branch_stock WHERE product_id = json_extract(j.value, '$[1]') AND branch_id = @to) AS to_on_hand,
          (SELECT COALESCE(stock_quantity, 0) FROM products WHERE id = json_extract(j.value, '$[1]')) AS total_on_hand
        FROM json_each(@lines) j ORDER BY j.key`,
      params: { lines: JSON.stringify(lines.map((line) => [line.productId, line.destProductId])), from: fromBranchId, to: toBranchId },
    }, {
      sql: `SELECT actor_id,request_id,request_digest,request_json,response_json,status FROM transfer_operation_receipts WHERE operation_id = @operation`,
      params: { operation: operationId },
    }]
    const results = await executeStockTransaction(db, [...statements, ...readBack, ordinaryBusinessMaintenanceGuard], 'retry')
    onHandRows = (results[statements.length]?.results ?? []) as typeof onHandRows
    committedReceipt = results[statements.length + 1]?.results?.[0] as TransferReceiptRow | undefined
  } catch (error) {
    const retryReceipt = await findTransferReceipt(db, user.id, clientRequestId)
    if (retryReceipt) {
      if (retryReceipt.request_digest !== requestDigest || retryReceipt.request_json !== requestJson) {
        return c.json({ error: 'client_request_id was already used for different transfer data.', code: 'idempotency_conflict' }, 409)
      }
      return c.json({ ...(transferReceiptResponse(retryReceipt) as Record<string, unknown>), replayed: true })
    }
    if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError) throw error
    const refusal = transferRefusal(error)
    if (refusal) return c.json(refusal.body, refusal.status)
    throw error
  }

  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'branches', { action: 'transfer' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'update' }))
  // Telegram: same resulting-on-hand alert as /transfer, one line per item
  // (the builder caps the list and states the remainder).
  c.executionCtx.waitUntil((async () => {
    const mergedInto = new Map(merges.map((merge) => [merge.productId, merge]))
    // A missing row stays null (shown as unknown), as the per-line reads did.
    const onHand = (value: unknown) => value == null ? null : Number(value) || 0
    const telegramLines = items.map((item, itemIndex) => ({
      product: productById.get(item.productId)?.name || `#${item.productId}`, quantity: item.quantity,
      receivedDate: receivedDateByItemIndex.get(itemIndex) || null,
      lot: lotCodeByItemIndex.get(itemIndex) || null,
      mergedInto: mergedInto.get(item.productId)?.mergedIntoProductName || null,
      fromOnHand: onHand(onHandRows[itemIndex]?.from_on_hand), toOnHand: onHand(onHandRows[itemIndex]?.to_on_hand),
      totalOnHand: onHand(onHandRows[itemIndex]?.total_on_hand),
    }))
    await sendTelegramEvent(c.env, {
      type: 'stock_out', heading: '🔁 Stock transferred',
      lines: formatTransferTelegramLines({ fromBranch: fromBranch?.name || null, toBranch: toBranch?.name || null, note: reason, by: actorSnapshot(user), items: telegramLines }),
    })
  })().catch((error) => console.error('[telegram] bulk transfer notification failed', error)))
  return c.json(transferReceiptResponse((committedReceipt ?? await findTransferReceipt(db, user.id, clientRequestId))!))
})


// GET /api/branches/:id/stock -- was a stub: no pagination, no summary, no
// stockState filter, and it selected FROM branch_stock (so products with no
// row there at all never appeared) with a bare `quantity` column instead of
// `branch_quantity` -- the field name Branches.tsx actually reads. Because
// `product.branch_quantity` was always undefined, the "in stock" filter in
// the UI (`Number(product.branch_quantity || 0) > 0`) filtered out every
// row, and because the response was a bare array (no `.summary`), all of
// the branch stat tiles collapsed to 0 regardless of real stock. Ported
// from backend/src/routes/branches.ts's paged handler; also keeps the
// original's non-paged array response for any caller that doesn't send
// page/pageSize/stockState.
const PAGED_STOCK_QUERY_KEYS = ['page', 'pageSize', 'page_size', 'stockState', 'stock_state', 'query', 'q']

function normalizePositiveInt(value: unknown, fallback: number, { min = 1, max = 500 } = {}): number {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, parsed))
}

// Per-branch stock search (Branches.tsx's per-branch search box, and
// TransferModal's product picker, both of which hit this endpoint with
// ?query=) used to be a single `lower(name/sku/barcode/brand/category)
// LIKE '%query%'` -- a literal, whole-string substring match with no
// tokenization. Reported bug ("2Medium" search miss, plus "can't search
// everything"/per-branch search not working): a product stored as e.g.
// "Medium (2)" or "Size 2 - Medium" never matched typing "2Medium" or
// "2 Medium" -- and more generally this path never got any of the
// conjoined/split-word, typo, word-reordering, or diacritic handling
// routes/products.ts's catalog search already has (see lib/searchMatch.ts's
// own top-of-file comment for the exact class of input that breaks a bare
// LIKE). Root cause: this endpoint predates products_fts and was never
// ported onto it when products.ts/inventory.ts were -- fixed here by
// reusing the exact same FTS5 + trigram + short-word/partial-word fallback
// stack products.ts's buildSearchFilters uses, scoped to
// PRODUCT_SEARCH_COLUMNS (name/sku/barcode) for the same reason products.ts
// dropped brand/category as free-text dims (see that constant's own
// comment -- both are already reachable via this page's own filter
// dropdowns, and stay out of the same-shaped noise problem here too).
function buildBranchStockWhere(c: any, branchId: number, lowStock: LowStockConfig, { includeStockState = true } = {}) {
  const where = [stockVisibleProductSql()]
  const params: Record<string, unknown> = { branchId }
  // `search` accepted as a third alias alongside query/q, same as
  // products.ts/inventory.ts -- an unrecognized key used to mean "return the
  // whole branch's stock" rather than an error.
  const rawQuery = String(c.req.query('query') || c.req.query('q') || c.req.query('search') || '')
  // THE FIX THIS LANE EXISTS FOR. This block used to be a fourth
  // hand-copy of the search tail, and it had drifted: it computed a
  // relevance rank ONLY when the typed text was a lone barcode, so every
  // ordinary name search through this endpoint -- the Transfer picker
  // (TransferModal) and the per-branch search box on the Branches page,
  // both of which send ?query= here -- came back in plain alphabetical
  // family order with no relevance term at all. The closest match landed
  // wherever the alphabet put it, which is the reported "it shows products
  // not really matched in top to bottom ... the likely result was at
  // bottom". Now on the same shared implementation as every other picker
  // (lib/productSearchQuery.ts), so it gains bm25 plus the exact-barcode/
  // exact-name/name-prefix tier, and a future picker cannot be built
  // without them.
  const searchQuery = buildProductSearchQuery(rawQuery, params, { rankedIds: parseRankedIds(c.req.query('rankIds'), c.req.query('rankTiers')) })
  if (searchQuery.whereClause) where.push(searchQuery.whereClause)
  if (searchQuery.activeWhereSql) where[0] = searchQuery.activeWhereSql
  const matchRankSql = searchQuery.matchRankSql
  const rankCteSql = searchQuery.rankCteSql
  const matchTierSql = searchQuery.matchTierSql
  const stockState = String(c.req.query('stockState') || c.req.query('stock_state') || 'positive').toLowerCase()
  if (includeStockState) {
    if (stockState === 'positive' || stockState === 'in_stock') where.push('COALESCE(bs.quantity, 0) > COALESCE(p.out_of_stock_threshold, 0)')
    // 'healthy' is the stricter subset of 'positive'/'in_stock' -- above the
    // low stock threshold, not just above zero/out threshold. See matching
    // comment in inventory.ts/products.ts.
    // See products.ts's matching clause: the out-of-stock term is explicit
    // because 'low >= out' stops being guaranteed once the alert can be off.
    if (stockState === 'healthy') where.push(`COALESCE(bs.quantity, 0) > COALESCE(p.out_of_stock_threshold, 0) AND COALESCE(bs.quantity, 0) > ${lowStockThresholdSql(lowStock, 'p.low_stock_threshold')}`)
    if (stockState === 'zero') where.push('COALESCE(bs.quantity, 0) = 0')
    if (stockState === 'low') where.push(`COALESCE(bs.quantity, 0) > COALESCE(p.out_of_stock_threshold, 0) AND COALESCE(bs.quantity, 0) <= ${lowStockThresholdSql(lowStock, 'p.low_stock_threshold')}`)
    if (stockState === 'out' || stockState === 'out_of_stock') where.push('COALESCE(bs.quantity, 0) <= COALESCE(p.out_of_stock_threshold, 0)')
  }
  return { where, params, stockState, matchRankSql, rankCteSql, matchTierSql }
}

app.get('/:id/stock', async (c) => {
  // Ordinary catalog/branch quantities are also available to Inventory
  // readers. This does not grant transfer planning or mutation authority.
  const user = c.get('user')
  if (getActionTier(user, 'branches', 'view') === 'none' && getActionTier(user, 'inventory', 'view') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const id = c.req.param('id')
  const db = getDb(c.env)
  const wantsPaged = PAGED_STOCK_QUERY_KEYS.some((key) => c.req.query(key) !== undefined)

  if (!wantsPaged) {
    // p.barcode is in this SELECT because the ONE consumer of this unpaged
    // branch -- TransferModal's bulk product picker -- filters and ranks the
    // whole list client-side over `[name, sku, barcode]` and carries its own
    // ScanSearchButton. The column was missing, so `product.barcode` was
    // `undefined` on every row and a scanned code could not match the product
    // it belongs to at all: measured live on the production snapshot, typing
    // 3348901486385 (SAUVAGE dior Parfum 100ml, present and in stock in this
    // branch) returned two unrelated Chanel rows and not the scanned product.
    // The picker's TransferProduct type has always declared `barcode?: string`
    // and the paged branch below already selects it; this is the payload
    // catching up with both. Ordering stays A-Z here -- the client ranks.
    const rows = await db.prepare(`
      SELECT p.id, p.name, p.sku, p.barcode, p.unit, p.selling_price_usd, p.selling_price_khr,
             p.purchase_price_usd, p.purchase_price_khr, p.low_stock_threshold, p.out_of_stock_threshold,
             COALESCE(bs.quantity, 0) AS branch_quantity
      FROM products p
      LEFT JOIN branch_stock bs ON bs.product_id = p.id AND bs.branch_id = @id
      WHERE ${stockVisibleProductSql()}
      ORDER BY p.name
    `).all({ id })
    return c.json(rows || [])
  }

  const branchId = Number.parseInt(id, 10)
  const page = normalizePositiveInt(c.req.query('page'), 1, { min: 1, max: 100000 })
  const pageSize = normalizePositiveInt(c.req.query('pageSize') || c.req.query('page_size'), 20, { min: 1, max: 100 })
  const seek = await readSwitch(c.env, 'inventory_seek')
  const lowStock = await loadLowStockConfig(c.env)
  const { where, params, stockState, matchRankSql, rankCteSql, matchTierSql } = buildBranchStockWhere(c, branchId, lowStock)
  const whereSql = `WHERE ${where.join(' AND ')}`
  const summaryWhere = buildBranchStockWhere(c, branchId, lowStock, { includeStockState: false })
  const summaryWhereSql = `WHERE ${summaryWhere.where.join(' AND ')}`
  // INNER JOIN, not LEFT: a product only "belongs" to this branch's stats/
  // listing once it actually has a branch_stock row here (created by a
  // transfer, a stock adjustment, or the default-branch backfill). LEFT
  // JOIN previously matched every active catalog product against every
  // branch regardless of whether it had ever been stocked there, so a
  // brand-new branch with genuinely zero products showed total=out=(every
  // active product in the whole catalog) instead of 0 -- reported as
  // "Branch 2 has no products inside but shows the total of all branches".
  const branchStockJoinSql = 'JOIN branch_stock bs ON bs.product_id = p.id AND bs.branch_id = @branchId'

  // total_products/in_stock/low_stock/out_of_stock/total_value_usd are
  // family-aware (see familyStockStats.ts) so they agree with `total`
  // below (the family-grouped pagination count for this same branch's
  // stock listing) -- previously this was a flat COUNT(*)/SUM() over every
  // variant row, which overcounted vs. the listing whenever grouped
  // products existed. positive_products/positive_value_usd are a distinct
  // "has any stock at all" metric (no family-grouped equivalent shown
  // elsewhere to reconcile against) and stay row-based, unchanged.
  // purchase_price_usd mirrors cost_price_usd but is DEFAULT 0, so a 0 there is
  // an unfilled mirror, not a recorded cost; the catalog cost decides then. A
  // recorded $0 (cost_price_usd = 0) is a real $0 and a NULL cost stays unknown.
  const positiveUnitCostSql = 'CASE WHEN p.purchase_price_usd > 0 THEN p.purchase_price_usd ELSE p.cost_price_usd END'
  const [familyStats, positiveRow] = await Promise.all([
    getFamilyStockStats({
      db,
      lowStock,
      joinSql: branchStockJoinSql,
      whereSql: summaryWhereSql,
      params: summaryWhere.params,
      qtyExpr: 'COALESCE(bs.quantity, 0)',
      positiveUnitCostSql: seek ? positiveUnitCostSql : undefined,
    }),
    seek ? Promise.resolve(undefined) : db.prepare(`
      SELECT
        SUM(CASE WHEN COALESCE(bs.quantity, 0) > 0 THEN 1 ELSE 0 END) AS positive_products,
        COALESCE(SUM(CASE WHEN COALESCE(bs.quantity, 0) > 0 AND ${positiveUnitCostSql} IS NOT NULL THEN bs.quantity * ${positiveUnitCostSql} END), 0) AS positive_value_usd,
        SUM(CASE WHEN COALESCE(bs.quantity, 0) > 0 AND ${positiveUnitCostSql} IS NULL THEN 1 ELSE 0 END) AS positive_stock_value_unknown_products
      FROM products p
      LEFT JOIN branch_stock bs ON bs.product_id = p.id AND bs.branch_id = @branchId
      ${summaryWhereSql}
    `).get(summaryWhere.params),
  ])
  // ON, the "has any stock" figures come out of the family stats statement (same rows, one pass); OFF, from their own statement.
  const positive = (seek ? familyStats : positiveRow) as Record<string, unknown> | undefined
  const summary = {
    total_products: familyStats.total_products,
    in_stock_products: familyStats.in_stock,
    healthy_products: familyStats.healthy,
    low_stock_products: familyStats.low_stock,
    out_of_stock_products: familyStats.out_of_stock,
    positive_products: Number(positive?.positive_products || 0),
    positive_value_usd: Number(positive?.positive_value_usd || 0),
    total_value_usd: familyStats.stock_value_usd,
    stock_value_unknown_products: familyStats.stock_value_unknown_products,
    stock_value_unknown_quantity: familyStats.stock_value_unknown_quantity,
    positive_stock_value_unknown_products: Number(positive?.positive_stock_value_unknown_products || 0),
  }

  // Grouped products (parent_id families) are treated as a single unit for
  // paging here too, same rule and same helper as products.ts/inventory.ts.
  const { items, total, totalPages } = await paginateProductFamilies<Record<string, unknown>>({
    db,
    selectColumns: `p.id, p.name, p.sku, p.barcode, p.brand, p.category, p.unit, p.selling_price_usd, p.selling_price_khr,
           p.purchase_price_usd, p.purchase_price_khr, p.cost_price_usd, p.cost_price_khr,
           p.low_stock_threshold, p.out_of_stock_threshold, p.created_at,
           COALESCE(bs.quantity, 0) AS branch_quantity`,
    joinSql: branchStockJoinSql,
    whereSql,
    params,
    page,
    pageSize,
    // Relevance first (exact barcode, then exact/prefix name, then bm25),
    // A-Z only as the tail -- same contract every other picker uses.
    familyOrderSql: buildFamilyRelevanceOrderSql('family_name ASC', {
      hasTier: Boolean(matchTierSql),
      hasRank: Boolean(matchRankSql),
    }),
    intraFamilyOrderSql: `${INTRA_FAMILY_NAME_BARCODE_SQL}, id ASC`,
    matchRankSql,
    rankCteSql,
    matchTierSql,
    // A list with no typed text is read by the seek page (one ranking pass, a keyed fetch of the rows) with its family lookups spelled as index seeks. Typed text keeps the default statements.
    seekPage: seek && !matchRankSql && !rankCteSql && !matchTierSql,
    parentSeek: seek && !matchRankSql && !rankCteSql && !matchTierSql,
  })

  return c.json({
    items,
    total,
    page,
    pageSize,
    stockState,
    totalPages,
    summary: summary || {},
  })
})

app.post('/', async (c) => {
  const user = c.get('user')
  // getActionTier (Part 546): folds the 'branches:add' override in.
  if (getActionTier(user, 'branches', 'add') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  return c.json({ error: CANONICAL_BRANCH_IDENTITY_ERROR, code: CANONICAL_BRANCH_IDENTITY_CODE }, 409)
})

app.put('/:id', async (c) => {
  const user = c.get('user')
  // getActionTier (Part 546): folds the 'branches:edit' override in.
  if (getActionTier(user, 'branches', 'edit') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const id = c.req.param('id')
  const body = await c.req.json<BranchInput & Record<string, unknown>>()
  const db = getDb(c.env)

  const current = await db.prepare('SELECT * FROM branches WHERE id = ?')
    .get<BranchIdentitySnapshot & { updated_at: string }>([id])
  try {
    assertUpdatedAtMatch('branch', current, getExpectedUpdatedAt(body))
  } catch (error) {
    if (error instanceof WriteConflictError) {
      const { body: conflictBody, status } = writeConflictResponse(error)
      return c.json(conflictBody, status)
    }
    throw error
  }
  if (!current) return c.json({ error: 'Branch not found' }, 404)
  const directory = Number(current.is_active) === 0
    ? await db.prepare('SELECT * FROM branches ORDER BY id').all<BranchIdentitySnapshot>()
    : []
  try {
    prepareCanonicalBranchUpdate(current, body, directory)
  } catch (error) {
    if (error instanceof CanonicalBranchIdentityError) {
      return c.json({ error: CANONICAL_BRANCH_IDENTITY_ERROR, code: CANONICAL_BRANCH_IDENTITY_CODE }, 409)
    }
    throw error
  }

  let committedBranch: BranchIdentitySnapshot | undefined
  try {
    await assertBranchEditEtag(current, body.expectedEditEtag)
    if (getActionTier(user, 'branches', 'edit') === 'review') {
      const columns = await db.prepare('PRAGMA table_info(pending_actions)').all<{ name: string }>()
      if (!columns.some(column => column.name === 'expected_entity_state_json')) throw new BranchEditConflictError('branch_review_schema_required')
    }
    const pendingId = await maybeQueueForReview(c.env, user, 'branches', {
      actionType: 'update',
      entityType: 'branch',
      entityId: Number(id),
      payload: body,
      expectedEntityStateJson: branchExpectedStateJson(current),
      summary: `Update branch #${id}${body.name ? ` "${body.name}"` : ''}`,
    })
    if (pendingId != null) return c.json({ success: true, pending: true, pendingActionId: pendingId }, 202)
    const statements = [...branchUpdateStatements(id, body, current, directory), ordinaryBusinessMaintenanceGuard,
      buildAuditStatement(user?.id ?? null, actorSnapshot(user), 'update', 'branch', id, { name: current.name }, branchEditHistory(current, body)),
      { sql: 'SELECT * FROM branches WHERE id=@branch_response_id', params: { branch_response_id: id } }]
    let results: Awaited<ReturnType<typeof db.batchOnce>>
    try {
      results = await db.batchOnce(statements)
    } catch (error) {
      if (isBranchEditGuardError(error)) throw error
      return c.json({ success: false, code: 'branch_edit_outcome_unknown', outcome: 'unknown', action: 'refresh_before_edit',
        error: 'The result of this branch edit could not be confirmed. It may have been saved. Refresh Branches and check the details before making another edit.' }, 503)
    }
    committedBranch = results[results.length - 1]?.results?.[0] as BranchIdentitySnapshot | undefined
  } catch (error) {
    const conflict = error instanceof BranchEditConflictError ? error : isBranchEditGuardError(error) ? new BranchEditConflictError() : null
    if (conflict) {
      if (conflict.code === 'branch_edit_conflict') {
        try {
          const latest = await db.prepare('SELECT * FROM branches WHERE id = ?')
            .get<BranchIdentitySnapshot & { updated_at: string | null }>([id])
          const { body: conflictBody } = writeConflictResponse(new WriteConflictError(
            'branch', latest || null, getExpectedUpdatedAt(body), latest ? 'updated' : 'deleted',
          ))
          return c.json({ ...conflictBody, error: conflict.message, code: conflict.code }, 409)
        } catch {}
      }
      return c.json({ success: false, error: conflict.message, code: conflict.code, conflict: true }, 409)
    }
    throw error
  }

  // Every product row lists the branches (name, is_active) beside its stock, so a branch edit turns the product lists over.
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'branches', { action: 'update', id }))
  // The edit re-stamps the branch name on the branch's sales (branchNameSnapshotStatements), which the Expenses list shows on its courier rows.
  c.executionCtx.waitUntil(broadcast(c.env, 'fees', { action: 'update' }))
  if (!committedBranch) throw new Error('The committed branch response is unavailable.')
  return c.json({ success: true, branch: { ...committedBranch, edit_etag: await branchEditEtag(committedBranch) } })
})

app.delete('/:id', async (c) => {
  const user = c.get('user')
  // getActionTier (Part 546): folds the 'branches:delete' override in.
  if (getActionTier(user, 'branches', 'delete') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  return c.json({ error: CANONICAL_BRANCH_IDENTITY_ERROR, code: CANONICAL_BRANCH_IDENTITY_CODE }, 409)
})

export default app
