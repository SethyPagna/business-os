import { countRawRows, executeRawRestoreStockTransaction, stockTransactionStatementCount } from './stockTransaction'
import { restoreStockAuthority } from './maintenance'
import type { Env } from '../index'
import { getPlanLimits } from './planTier'
import { planHasFeature, planWithoutGrant } from './productPlan'
import { scheduledBackupCoverageMs, scheduledBackupGate, scheduledBackupNightOf } from './backupSchedule'
import { copyObject, listObjects } from './r2'
import { streamBackupEvents, type BackupStreamEvent } from './backupRestoreStream'
import { assertCustomTableName } from './customTableName'
import { containsEmbeddedMarkup, judgeStoredMedia, otherMediaContentType } from './uploadSecurity'

export const CLOUDFLARE_BACKUP_PREFIX = 'backups/cloudflare/'
export const CLOUDFLARE_BACKUP_KEEP = 2
export const CLOUDFLARE_BACKUP_SECTION_KEEP = 3
/** A backup made by itself before a restore or a reset is the way back from it: kept this long whatever comes after it, and always the newest few. */
export const CLOUDFLARE_BACKUP_BEFORE_DAYS = 30
// Drive restores are first staged and structurally validated under this flat
// prefix. They are intentionally excluded from normal R2 backup listing and
// retention so a temporary recovery candidate can never evict either of the
// two locally-created finalized backups.
export const DRIVE_STAGED_BACKUP_PREFIX = `${CLOUDFLARE_BACKUP_PREFIX}drive-staged-`

// Shared asset pool. Every full backup used to copy ALL of uploads/ into its own folder, so keeping 7 daily + 2 manual
// backups meant nine copies of every image (~8 GB for ~0.9 GB of uploads). Now an asset is copied ONCE per
// (source key + etag) into this pool and every backup that references that version points at the same object. The pool
// is deliberately OUTSIDE CLOUDFLARE_BACKUP_PREFIX ('backups/cloudflare/'): the per-folder orphan sweep and the manifest
// listing must never see it. It is pruned only by sweepAssetPool, which deletes an object only when no surviving backup
// sidecar (state.json) references it.
export const BACKUP_ASSET_POOL_PREFIX = 'backups/asset-pool/'
export const ASSET_LAYOUT_POOL = 'pool-v1' as const

type AssetEntry = { key: string; size?: number; uploaded?: string | null; etag?: string }

// The version of an upload: its etag; a store that reports none falls back to size + upload time.
function assetVersionToken(asset: AssetEntry): string {
  const etag = String(asset.etag || '').replace(/^W\//, '').replace(/"/g, '')
  if (etag) return etag.replace(/[^A-Za-z0-9._-]/g, '_')
  const uploadedMs = asset.uploaded ? Date.parse(asset.uploaded) : 0
  return `v${Number(asset.size) || 0}-${Number.isFinite(uploadedMs) ? uploadedMs : 0}`
}

/** Pool object name for one version of one upload: backups/asset-pool/<path under uploads/>@<etag>. */
export function assetPoolKey(asset: AssetEntry): string {
  return `${BACKUP_ASSET_POOL_PREFIX}${asset.key.replace(/^uploads\//, '')}@${assetVersionToken(asset)}`
}

// Real R2 object-copy is a get()+put() (see r2.ts's copyObject) -- one
// subrequest pair per asset. Workers' free-plan subrequest-per-invocation
// ceiling means a catalog with thousands of images can't all be copied in
// one backup call; this caps how many asset *bytes* get copied per backup
// run so the call stays inside that budget rather than failing partway
// with no visibility. Assets beyond the cap are still LISTED in the
// manifest (as before) but their bytes are not copied this run --
// `summary.assetsBackedUp` vs `summary.assetsSkipped` makes that visible
// instead of silently claiming a complete asset backup that isn't one.
// Each copy is one R2 get plus one R2 put -- two internal-service
// subrequests. A4 (session 05) re-based this onto the Feb-2026 platform:
// Workers Paid now allows 10,000 subrequests per invocation (pinned
// explicitly in wrangler.toml), so 100 copies = ~200 subrequests, 2% of
// the budget, with the lifecycle state read/write, manifest work and
// queue send costing single digits on top. The copies run SEQUENTIALLY
// (each awaited), so the real per-run bound is wall time: ~100-200ms per
// asset copy keeps a full slice inside ~10-20s, which both the manual
// request path and the queue continuation tolerate. Full coverage of the
// ~20k-object catalog drops from ~1,000 runs to ~200. History: this was
// 20 under the Free plan's older model (and 40 before that, which could
// fail before the continuation was recorded). Exported so the regression
// tests seed their fixtures relative to the real cap instead of pinning
// a copy of the number that silently drifts.
export const MAX_ASSET_BYTES_PER_BACKUP = 100
const MAX_ASSET_COPY_ATTEMPTS = 3
const BACKUP_LIFECYCLE_FORMAT = 'business-os-cloudflare-backup-state'
const BACKUP_LIFECYCLE_VERSION = 1
const MANAGED_BACKUP_MARKER = 'sidecar-v1'
const STALE_BACKUP_MS = 24 * 60 * 60 * 1000

// A single backup run can only ever byte-copy MAX_ASSET_BYTES_PER_BACKUP
// assets, so full coverage of a catalog bigger than that has to come from
// several runs. Left alone, "several runs" wasn't actually guaranteed to
// converge: each run just took R2's list-order "first N", so if the
// catalog's key order didn't shift between runs (the common case), every
// run copied the *same* first 40 assets forever and the rest were never
// backed up. This cursor (persisted in KV, the same binding
// storeSystemJob/getSystemJob already use for cross-invocation state)
// makes each run resume where the previous one left off and wrap back to
// the start once it reaches the end -- so ceil(assetCount / cap) runs are
// enough to genuinely cover every asset at least once, instead of
// however many runs happen to get lucky with list-order churn.
const BACKUP_ASSET_CURSOR_KEY = 'system-cursor:backup-asset-copy'

async function getAssetCopyCursor(env: Env): Promise<string | null> {
  return (await env.CACHE.get(BACKUP_ASSET_CURSOR_KEY)) || null
}

async function setAssetCopyCursor(env: Env, key: string | null): Promise<void> {
  if (key) await env.CACHE.put(BACKUP_ASSET_CURSOR_KEY, key)
  else await env.CACHE.delete(BACKUP_ASSET_CURSOR_KEY)
}

// Picks the next slice of assets to byte-copy this run, starting right
// after wherever the last run's cursor left off, wrapping around to the
// front of the list if the tail doesn't have a full cap's worth left.
// Exported (in addition to being used internally) purely so the resume
// behavior itself -- not just its effect on a full createCloudflareBackup
// run -- has a direct, isolated regression test.
export function selectAssetsToCopy(
  assets: Array<{ key: string }>,
  cursorKey: string | null,
  cap = MAX_ASSET_BYTES_PER_BACKUP,
): Array<{ key: string }> {
  if (!assets.length) return []
  const cursorIndex = cursorKey ? assets.findIndex((asset) => asset.key === cursorKey) : -1
  const startIndex = cursorIndex >= 0 ? cursorIndex + 1 : 0
  let toCopy = assets.slice(startIndex, startIndex + cap)
  if (toCopy.length < cap && startIndex > 0) {
    const remaining = cap - toCopy.length
    toCopy = toCopy.concat(assets.slice(0, Math.min(remaining, startIndex)))
  }
  return toCopy
}

// Ordered by FK dependency: restore INSERTs in this order (parents first)
// and DELETEs in reverse (children first), so every child table must appear
// AFTER every table it references.
//
// Part-77 CRITICAL (x3 audits) + b9's follow-up sweep of every CREATE TABLE
// in migrations/: this list had drifted far behind the schema -- the whole
// lot ledger (product_batches / branch_batch_stock / *_batch_allocations),
// damaged_stock_lots, fees (real money records), loyalty_point_adjustments
// (member balances are COMPUTED from these), return_replacement_items,
// promotion_rules, user notes, duplicate dismissals, the import
// commit/guard ledgers (idempotency truth -- losing them lets a re-queued
// chunk re-apply stock), share submissions, dated-count actions, rfid_tags
// and ai_provider_configs were ALL absent, so every full backup silently
// dropped them and every restore came back without them.
//
// Deliberately still excluded (with reasons, so the next sweep doesn't have
// to re-derive them): user_sessions/trusted_devices/shop_devices/verification_codes/
// login_lockouts/rate_limit_events (auth ephemera -- a restore must not
// resurrect sessions or half-done resets), cache_versions/quota_usage
// (runtime state), image_audit/image_audit_state (regenerated by the 6h
// sweep), bulk_delete_jobs (transient job state), rfid_events/
// rfid_scan_sessions/rfid_session_items (scan telemetry),
// ai_response_logs (logs), organizations/organization_groups (owned and
// reseeded by coreDataInvariants -- restoring an old org identity row would
// fight its PREVIOUS_IDENTITIES adoption), business_os_migration_status
// (live migration bookkeeping), import_job_rows/import_job_source_rows/
// import_job_row_signatures/import_job_image_matches/import_job_image_renames
// (bulky regenerable staging the K4 retention sweep prunes -- import_job_rows,
// the per-row analyze/apply RESULT log, was originally IN this list and on
// production reached 244k rows / ~246MB, which alone made the streamed backup
// manifest large enough to push a full scheduled backup toward the CPU /
// wall-time ceiling; it is the 24h detail tier, not business data, and its
// re-apply safety lives in the separately-kept import_*_commits/guards
// idempotency ledgers, so dropping it costs a restore neither correctness nor
// idempotency),
// sales_daily_totals (0308 -- derived: one cache row per business date that the recompute cron rebuilds from the sales tables; a restore rotates the
// data epoch, which makes every stored day unservable until it is recomputed, so restoring an old copy of it could only ever be wrong),
// the five sales_day_* tables (0333 -- the same stored days as rows, derived from sales_daily_totals.payload by the same cron step: excluded for the same reason),
// system_flags (0089 -- the restore MAINTENANCE flag lives there precisely
// so the restore that sets it cannot delete it; backing it up would restore
// a stale "maintenance on" state; a few marks in it travel in parts of the set of their own, see MARKS_CARRIED), and the per-custom-table data tables
// (dynamic DDL -- flagged in progress.md, not silently coverable by a
// static list).
// The only rows of system_flags that travel, each with what it says: a set carries them in its `marks` parts and the load into
// an empty database (lib/backupLoad.ts) writes them. Nothing else goes into a file or is taken from one, and a restore in the
// app touches none. test-backup-load-marks-pure.cjs asks that every key in the code is listed there as travelling or staying.
const SALE_MARKS = 'loyalty_sale_earning:' // every key that begins with it: how one sale was judged for points
const MARKS_CARRIED: Readonly<Record<string, string>> = {
  read_switches: 'the read switches that are on',
  loyalty_points_reset: 'from when on sales earn points',
  cost_zero_watermark: 'which old $0 costs are unproven',
  multilot_revert_watermark: 'which old removals cannot be taken back exactly',
  stock_schema_receipt_boundary: 'the last stock receipt before the stock rules',
  plan_grant: 'the plan given to the shop',
}
export const carriesMark = (key: string): boolean => key.startsWith(SALE_MARKS) || Object.prototype.hasOwnProperty.call(MARKS_CARRIED, key)
// Seeks those keys alone. ';' is the character after ':'.
const MARKS_PAGE_SQL = `SELECT key, value FROM system_flags WHERE key > ? AND key IN (${Object.keys(MARKS_CARRIED).map((key) => `'${key}'`).join(', ')})
  UNION ALL SELECT key, value FROM system_flags WHERE key > max(?, '${SALE_MARKS}') AND key < '${SALE_MARKS.slice(0, -1)};' ORDER BY key LIMIT ?`

/** The mark parts of a set as they are read; one that is null, or no object, means that the set has no marks at all. */
const joinedMarks = (so: unknown, part: unknown): object | null =>
  (so === null || !part || typeof part !== 'object' || Array.isArray(part) ? null : Object.assign(so ?? {}, part))

/** The marks of a read set, without anything a set does not carry; null when the set has no such part. */
function marksOfSet(part: unknown): Record<string, string> | null {
  if (!part || typeof part !== 'object' || Array.isArray(part)) return null
  return Object.fromEntries(Object.entries(part).filter((mark): mark is [string, string] => typeof mark[1] === 'string' && carriesMark(mark[0])))
}

export const BACKUP_TABLES = [
  'settings',
  'roles',
  'users',
  // The cashier names of the old system (0098): a restore of `users` cascades them away, so they travel with their users.
  'user_aliases',
  'user_notes',
  'pending_actions',
  'branches',
  'categories',
  'units',
  'suppliers',
  'customers',
  // Website member accounts. They hold password hashes, as `users` does.
  'portal_accounts',
  // What staff did with a member (0342): its lines carry the counter of the member above, so both come from one moment. No foreign keys.
  'portal_member_events',
  'customer_receivables',
  'supplier_invoices',
  'customer_share_submissions',
  'delivery_contacts',
  'contact_duplicate_dismissals',
  // 0166: the merged customers as they were (names, phones), the only way back from that merge. No foreign keys, so its position is free.
  'customer_merge_map_0166',
  'products',
  'product_duplicate_dismissals',
  'product_conflict_marks',
  'product_batches',
  // Typed cost prices: the cost formula starts from the latest one (lib/catalogCostRecompute.ts).
  'product_cost_entries',
  'branch_stock',
  'branch_batch_stock',
  'damaged_stock_lots',
  'dated_stock_count_batch_actions',
  'rfid_tags',
  'product_images',
  'file_assets',
  'promotions',
  'promotion_rules',
  'ai_provider_configs',
  'shift_sessions',
  'shift_session_amendments',
  // The figures each shift was closed on (0237, N4): immutable children of
  // shift_sessions, restored after it like the amendment ledger.
  'shift_close_figures',
  'sales',
  'sale_items',
  'sale_item_batch_allocations',
  'returns',
  'return_mutation_receipts',
  'return_create_receipts',
  'return_items',
  'return_item_batch_allocations',
  'return_replacement_items',
  // The expense label and custom-type catalogs (0292): the choices and archive flags; expenses keep their own text.
  'fee_types',
  'fee_labels',
  'fees',
  // Manual-expense retry receipts identify fees and must survive with them;
  // otherwise a restored browser retry could commit the same expense twice.
  'fee_operation_receipts',
  'loyalty_point_adjustments',
  'inventory_movements',
  'stock_transfers',
  'stock_row_moves',
  'import_jobs',
  'import_job_files',
  'import_job_batches',
  'import_job_errors',
  'import_auto_merges',
  'import_sales_commits',
  'import_stock_action_commits',
  'import_stock_action_groups',
  'import_stock_action_guards',
  'google_drive_sync_entries',
  'action_history',
  // Scoped Set operations (0193) reference action_history and hold the exact
  // lot/branch snapshots their undo/redo replays; restore them after history.
  'stock_lot_adjustment_operations',
  'transfer_operation_receipts',
  'transfer_operation_members',
  'undo_snapshots',
  // A global conflict review owns its groups and independent-removal
  // receipts. Keep these after every referenced product/history/snapshot
  // parent, then restore each review before its children.
  'product_conflict_action_reviews',
  'product_conflict_action_groups',
  'product_conflict_action_group_members',
  'product_remove_operations',
  // Selected-conflict run receipts are durable idempotency/continuation state.
  // Restore the parent run before its product/history-linked case children.
  'product_conflict_merge_runs',
  'product_conflict_merge_run_cases',
  'sale_amendments',
  'sale_write_revisions',
  // 0271 payment ledger: append-only like sale_amendments, no FK, children of the sale ids restored above.
  'sale_payment_events',
  // Durable monetary-mutation receipts reference action_history above; their
  // members are children of the receipt. sale_mutation_guards is transient.
  'sale_mutation_receipts',
  'sale_mutation_members',
  'sale_incident_recovery_receipts',
  'sale_incident_recovery_members',
  'sale_not_paid_stock_recovery_receipts',
  'sale_not_paid_stock_recovery_members',
  'sale_bulk_operations',
  'sale_bulk_members',
  'return_write_revisions',
  'return_bulk_operations',
  'return_bulk_members',
  // Immutable Sales Records rows reference sales and the durable operation
  // identities above. This position inserts parents first and reverse-deletes
  // the events before any parent during restore.
  'sale_record_events',
  // Durable stock receipts reference history/snapshots, products/lots and
  // movements above. Retained revision tombstones must round-trip unchanged.
  'stock_session_revisions',
  'stock_session_operations',
  'stock_session_members',
  // No foreign keys, so position is free. Per-line stock idempotency (0192): a
  // restore without these receipts lets a replayed stock request apply twice.
  'stock_mutation_receipts',
  // Import stock-skip ledger and its guard (0235) change stock math for imported
  // sales; sale_status_normalization_ledger (0263) is the correction evidence
  // for the held 0264 repair.
  'imported_sale_stock_skip_0235',
  'imported_sale_stock_skip_guard_0235',
  'sale_status_normalization_ledger',
  // Inventory-check history (0259) and the branch-cutover journal (0224): immutable by trigger
  // except while the restore maintenance flag is set (0268). Sessions first: items and events
  // reference them. branch_cutovers has no foreign keys.
  'inventory_check_sessions',
  'inventory_check_items',
  'inventory_check_events',
  'inventory_check_approvals',
  'inventory_check_lot_lines',
  'branch_cutovers',
  'audit_logs',
  'custom_tables',
  'custom_fields',
] as const

/** Backed up until 31 Aug 2026: a set from then still holds them, and is no newer one for it. Their rows are passed over. */
const RETIRED_BACKUP_TABLES: ReadonlySet<string> = new Set(['import_job_rows', 'promotion_product_links', 'portal_business_profile', 'portal_faqs'])

// The migration that created each table above, so a restore can tell a table an older set never could hold from one it lost.
// scripts/test-backup-restore-older-pure.cjs derives it from the migrations folder.
export const BACKUP_TABLE_BORN: Record<string, number> = Object.fromEntries(Object.entries({
  1: 'settings roles users branches categories units suppliers customers customer_share_submissions delivery_contacts products '
    + 'product_batches branch_stock branch_batch_stock rfid_tags product_images file_assets ai_provider_configs sales sale_items '
    + 'sale_item_batch_allocations returns return_items return_item_batch_allocations inventory_movements stock_transfers stock_row_moves '
    + 'import_jobs import_job_files import_job_batches import_job_errors google_drive_sync_entries action_history audit_logs custom_tables custom_fields',
  2: 'promotions',
  13: 'user_notes',
  18: 'fees',
  25: 'pending_actions',
  28: 'loyalty_point_adjustments',
  34: 'contact_duplicate_dismissals',
  35: 'dated_stock_count_batch_actions',
  56: 'import_stock_action_commits',
  57: 'import_stock_action_guards',
  60: 'import_sales_commits',
  63: 'import_stock_action_groups',
  71: 'promotion_rules',
  74: 'damaged_stock_lots return_replacement_items',
  76: 'import_auto_merges',
  83: 'product_duplicate_dismissals',
  87: 'portal_accounts',
  88: 'supplier_invoices',
  94: 'customer_receivables',
  97: 'undo_snapshots',
  98: 'user_aliases',
  115: 'sale_amendments',
  116: 'shift_sessions',
  118: 'shift_session_amendments',
  120: 'sale_write_revisions sale_bulk_operations sale_bulk_members',
  124: 'stock_session_revisions stock_session_operations stock_session_members',
  125: 'return_write_revisions return_bulk_operations return_bulk_members',
  126: 'sale_mutation_receipts sale_mutation_members',
  136: 'product_conflict_merge_runs product_conflict_merge_run_cases',
  138: 'product_conflict_action_reviews product_conflict_action_groups product_conflict_action_group_members product_remove_operations',
  140: 'return_mutation_receipts sale_record_events',
  142: 'return_create_receipts',
  145: 'sale_incident_recovery_receipts sale_incident_recovery_members',
  146: 'sale_not_paid_stock_recovery_receipts sale_not_paid_stock_recovery_members',
  148: 'transfer_operation_receipts',
  150: 'fee_operation_receipts',
  151: 'transfer_operation_members',
  166: 'customer_merge_map_0166',
  177: 'product_cost_entries',
  192: 'stock_mutation_receipts',
  193: 'stock_lot_adjustment_operations',
  224: 'branch_cutovers',
  235: 'imported_sale_stock_skip_0235 imported_sale_stock_skip_guard_0235',
  237: 'shift_close_figures',
  259: 'inventory_check_sessions inventory_check_items inventory_check_events',
  263: 'sale_status_normalization_ledger',
  271: 'sale_payment_events',
  273: 'product_conflict_marks',
  286: 'inventory_check_approvals',
  292: 'fee_types fee_labels',
  294: 'inventory_check_lot_lines',
  342: 'portal_member_events',
}).flatMap(([migration, tables]) => tables.split(' ').map((table) => [table, Number(migration)])))

type BackupTable = {
  columns: string[]
  rows: Array<Record<string, unknown>>
}

type BackupPayload = {
  format: 'business-os-cloudflare-backup'
  formatVersion: 1
  createdAt: string
  source: 'manual' | 'scheduled'
  runtime: 'cloudflare-workers'
  tables: Record<string, BackupTable>
  r2: {
    bucket: string
    // Every uploads/ key that existed at backup time (manifest only).
    assets: Array<{ key: string; size?: number; uploaded?: string | null; etag?: string }>
    // How the copied bytes are stored: 'pool-v1' = the shared asset pool (BACKUP_ASSET_POOL_PREFIX, one object per
    // source key + etag, shared by every backup that references it); absent = the older per-backup assets/ folder.
    assetLayout?: 'pool-v1'
    // Subset of the above whose actual bytes were copied into this
    // backup's own assets/ prefix -- these are the ones restore can bring
    // back for real. assetsPrefix is where they live, e.g.
    // "backups/cloudflare/business-os-cloudflare-<stamp>/assets/".
    assetsPrefix: string
    copiedKeys: string[]
    // Only present on a QUEUE-DRIVEN backup (env.BACKUP_QUEUE bound -- see
    // createCloudflareBackup/continueCloudflareBackupAssetCopy below).
    // nextIndex is an offset into THIS manifest's own r2.assets array (a
    // snapshot fixed at creation time, unlike the no-queue fallback's
    // cross-run rotating cursor) -- continueCloudflareBackupAssetCopy
    // resumes from here and advances it, chunk by chunk, until complete.
    assetCopyProgress?: { nextIndex: number; complete: boolean }
  }
  summary: {
    tableCount: number
    rowCount: number
    assetCount: number
    assetsBackedUp: number
    assetsSkipped: number
    // Latest applied migration name at backup time (e.g. "0085_..."), so a
    // restore can refuse a backup taken on a NEWER schema than the live
    // database -- the column-intersection insert below would otherwise
    // silently drop the newer columns' data. Absent on older backups.
    schemaMigration?: string | null
    // How many marks the set holds; null when they could not be read. Absent on older backups and on a set of a few tables.
    marks?: number | null
  }
}

// Latest applied migration name, from wrangler's own bookkeeping table.
// Best-effort: a fresh test database (or a very old deployment) may not
// have d1_migrations at all -- then this is null and the restore-time
// schema comparison simply doesn't run.
async function latestAppliedMigration(env: Env, knownTables?: ReadonlySet<string>): Promise<string | null> {
  try {
    if (knownTables ? !knownTables.has('d1_migrations') : !(await presentTableNames(env, ['d1_migrations'])).has('d1_migrations')) return null
    const row = await env.DB.prepare('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1').first<{ name: string }>()
    return row?.name || null
  } catch (_) {
    return null
  }
}

// Migrations are named NNNN_description.sql; the leading number is the
// schema ordering. Null when the name doesn't carry one.
export function migrationNumber(name: string | null | undefined): number | null {
  const match = /^(\d+)/.exec(String(name || '').trim())
  return match ? Number(match[1]) : null
}

// Migration 0270 wrote every permission the Worker used to imply (Settings Full => Drive, Identity, Policies, Receipts, the Website
// Editor, the Library and AI keys; Inventory => count sessions) into roles.permissions and users.permissions. A backup taken before
// it still holds the implicit-only shapes; restoring one as-is would strip those accounts, so the restore re-applies the mapping.
export const PERMISSION_EXTRAS_MIGRATION = 270
const PERMISSION_EXTRAS_CHUNK = 80

async function materializeRestoredPermissionExtras(env: Env, restoreToken: string, source: string): Promise<number> {
  // Loaded on demand: only a restore of a pre-0270 backup runs it, and every other caller of this module never needs it.
  const { materializePermissionExtras } = await import('./permissionExtras')
  const roleRows = await env.DB.prepare('SELECT id, code, permissions FROM roles').all<{ id: number; code: string | null; permissions: string | null }>()
  const userRows = await env.DB.prepare('SELECT id, role_id, permissions FROM users').all<{ id: number; role_id: number | null; permissions: string | null }>()
  countRawRows([roleRows, userRows])
  const roles = roleRows.results || []
  const users = userRows.results || []
  const plan = materializePermissionExtras(roles, users)
  const statements: D1PreparedStatement[] = [
    ...plan.roles.map((row) => env.DB.prepare("UPDATE roles SET permissions = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(row.permissions, row.id)),
    ...plan.users.map((row) => env.DB.prepare('UPDATE users SET permissions = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').bind(row.permissions, row.id)),
  ]
  for (let i = 0; i < statements.length; i += PERMISSION_EXTRAS_CHUNK) {
    await executeRawRestoreStockTransaction(env.DB, statements.slice(i, i + PERMISSION_EXTRAS_CHUNK), await restoreStockAuthority(env, restoreToken, source))
  }
  return statements.length
}

// Migration 0336 gave every account the one organisation (and its default group). A backup taken before it holds those accounts with none, and the migration
// never reruns, so the restore applies the same two guarded statements (the text of migration 0336, pinned equal by test-backup-restore-account-organization-pure)
// right after the rows are inserted. Count rows a backup holds under no organisation are not touched here: their immutability triggers forbid the change.
export const ACCOUNT_ORGANIZATION_MIGRATION = 336
export const RESTORED_ACCOUNT_ORGANIZATION_SQL = [
  `UPDATE users SET organization_id = (SELECT id FROM organizations)
  WHERE organization_id IS NULL AND (SELECT COUNT(*) FROM organizations) = 1`,
  `UPDATE users SET organization_group_id = (SELECT g.id FROM organization_groups g WHERE g.organization_id = (SELECT id FROM organizations) AND g.is_active = 1 ORDER BY g.is_default DESC, g.id ASC LIMIT 1)
  WHERE organization_group_id IS NULL AND (SELECT COUNT(*) FROM organizations) = 1
    AND EXISTS (SELECT 1 FROM organization_groups g WHERE g.organization_id = (SELECT id FROM organizations) AND g.is_active = 1)`,
] as const

async function assignRestoredAccountsOrganization(env: Env, restoreToken: string, source: string): Promise<void> {
  await executeRawRestoreStockTransaction(env.DB, RESTORED_ACCOUNT_ORGANIZATION_SQL.map((sql) => env.DB.prepare(sql)), await restoreStockAuthority(env, restoreToken, source))
}

// Message shape sent to (and read back from) BACKUP_QUEUE. Kept minimal --
// everything else needed to resume (which assets, which prefix, what's
// been copied so far) lives on the manifest itself, read fresh by
// continueCloudflareBackupAssetCopy on each invocation, not carried in the
// message.
export type BackupQueueMessage = { kind: 'backup-continue'; backupName: string; nextIndex?: number }

export type BackupLifecycleState = {
  format: typeof BACKUP_LIFECYCLE_FORMAT
  version: typeof BACKUP_LIFECYCLE_VERSION
  backupName: string
  manifestKey: string
  createdAt: string
  updatedAt: string
  finalizedAt?: string
  source: 'manual' | 'scheduled'
  status: 'copying' | 'finalized' | 'partial' | 'failed'
  assetsPrefix: string
  // 'pool-v1': copied bytes live in the shared pool, named by assetPoolKey(asset); absent: per-backup assets/ folder.
  assetLayout?: 'pool-v1'
  assets: BackupPayload['r2']['assets']
  copiedKeys: string[]
  pendingKeys: string[]
  failedKeys: string[]
  attempts: Record<string, number>
  systemJobId?: string
  // Set when a continuation slice found a changed version of an upload AFTER the manifest was written: the sidecar names the
  // version that was copied, the (immutable) manifest still names the one it listed. A Drive copy is manifest-only, so such a
  // set is never mirrored to Drive (a Drive-only restore would otherwise get a different version than the set copied).
  manifestAssetsStale?: boolean
}

function backupStateKey(backupName: string): string {
  return `${CLOUDFLARE_BACKUP_PREFIX}${backupName}/state.json`
}

async function putBackupState(env: Env, state: BackupLifecycleState): Promise<void> {
  state.updatedAt = new Date().toISOString()
  await env.ASSETS.put(backupStateKey(state.backupName), JSON.stringify(state), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    customMetadata: { format: BACKUP_LIFECYCLE_FORMAT, status: state.status, updatedAt: state.updatedAt },
  })
}

export async function getCloudflareBackupState(env: Env, backupName: string): Promise<BackupLifecycleState | null> {
  const object = await env.ASSETS.get(backupStateKey(backupName))
  if (!object) return null
  const state = await object.json<BackupLifecycleState>()
  if (state?.format !== BACKUP_LIFECYCLE_FORMAT || state.version !== BACKUP_LIFECYCLE_VERSION) return null
  return state
}

async function syncLinkedBackupJob(env: Env, state: BackupLifecycleState): Promise<void> {
  if (!state.systemJobId) return
  const current = await getSystemJob(env, state.systemJobId)
  if (!current) return
  const total = state.assets.length
  const progress = state.status === 'finalized' || state.status === 'failed'
    ? 100
    : total
      ? Math.max(5, Math.min(99, Math.round((state.copiedKeys.length / total) * 100)))
      : 5
  const status = state.status === 'finalized'
    ? 'completed'
    : state.status === 'failed' || state.status === 'partial'
      ? 'failed'
      : 'running'
  const message = state.status === 'finalized'
    ? 'Cloudflare backup finalized'
    : state.status === 'failed' || state.status === 'partial'
      ? `Cloudflare backup incomplete (${state.failedKeys.length || state.pendingKeys.length} asset(s) unavailable)`
      : `Cloudflare backup copying assets (${state.copiedKeys.length}/${total})`
  await storeSystemJob(env, {
    ...current,
    status,
    progress,
    message,
    error: status === 'failed' ? message : null,
    finished_at: status === 'running' ? null : new Date().toISOString(),
  })
}

export async function linkCloudflareBackupJob(env: Env, backupName: string, systemJobId: string): Promise<void> {
  const state = await getCloudflareBackupState(env, backupName)
  if (!state) return
  state.systemJobId = systemJobId
  await putBackupState(env, state)
  await syncLinkedBackupJob(env, state)
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function stamp(date = new Date()): string {
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
}

function qid(id: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) throw new Error(`Unsafe SQL identifier: ${id}`)
  return `"${id}"`
}

// One exact scan of the schema for every wanted table; the caller keeps its own order.
async function presentTableNames(env: Env, tables: readonly string[]): Promise<Set<string>> {
  if (!tables.length) return new Set()
  const result = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (SELECT value FROM json_each(?))").bind(JSON.stringify(tables)).all<{ name: string }>()
  countRawRows(result)
  return new Set((result.results || []).map((row) => row.name))
}

async function tableColumns(env: Env, table: string): Promise<string[]> {
  const result = await env.DB.prepare(`PRAGMA table_info(${qid(table)})`).all<{ name: string }>()
  countRawRows(result)
  return (result.results || []).map((row) => row.name).filter(Boolean)
}

async function captureRowidUpperBounds(env: Env, tables: readonly string[], bound: 'MAX(rowid)' | 'COUNT(*)' = 'MAX(rowid)'): Promise<Map<string, number | null>> {
  if (!tables.length) return new Map()
  const results = await env.DB.batch<{ upper: number | null }>(
    tables.map((table) => env.DB.prepare(`SELECT ${bound} AS upper FROM ${qid(table)}`)),
  )
  countRawRows(results)
  if (results.length !== tables.length) throw new Error('Incomplete backup row bounds')
  return new Map(tables.map((table, index) => {
    const rows = results[index].results
    if (!rows || rows.length !== 1 || (rows[0].upper !== null && !Number.isSafeInteger(rows[0].upper))) {
      throw new Error(`Invalid backup row bound: ${table}`)
    }
    return [table, rows[0].upper]
  }))
}

async function listAssets(env: Env) {
  const assets: BackupPayload['r2']['assets'] = []
  let cursor: string | undefined
  do {
    const page = await env.ASSETS.list({ prefix: 'uploads/', cursor, limit: 1000 })
    for (const object of page.objects || []) {
      assets.push({ key: object.key, size: object.size, uploaded: object.uploaded?.toISOString?.() || null, ...(object.etag ? { etag: object.etag } : {}) })
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return assets
}

export async function listCloudflareBackups(env: Env) {
  const items: Array<{
    key: string
    name: string
    size: number
    uploaded: string | null
    status: 'copying' | 'finalized' | 'partial' | 'failed'
    finalized: boolean
    // What took it (manifest customMetadata); null on backups from before the field was stamped.
    source: 'manual' | 'scheduled' | null
    // 'full' or 'section' (manifest customMetadata); null on backups from before the field was stamped.
    scope: 'full' | 'section' | null
    // Made by itself before a restore, a reset or a repair: it does not count among the ones made by hand.
    before: boolean
    // false when the manifest's asset list no longer matches what the set copied (see manifestAssetsStale).
    manifestAssetsCurrent: boolean
  }> = []
  let cursor: string | undefined
  do {
    const page = await env.ASSETS.list({
      prefix: CLOUDFLARE_BACKUP_PREFIX,
      // Top level only: manifests are <name>.json directly under the prefix, while every copied asset of every retained set
      // lives below <name>/assets/. Without the delimiter each listing walked all of them (9 sets x uploads/).
      delimiter: '/',
      cursor,
      limit: 1000,
      include: ['customMetadata'],
    })
    for (const object of page.objects || []) {
      if (!object.key.endsWith('.json')) continue
      if (object.key.startsWith(DRIVE_STAGED_BACKUP_PREFIX)) continue
      // state.json lives under a backup folder and is not a backup manifest.
      if (object.key.endsWith('/state.json')) continue
      const name = object.key.slice(CLOUDFLARE_BACKUP_PREFIX.length)
      const backupName = name.replace(/\.json$/, '')
      const managed = object.customMetadata?.lifecycle === MANAGED_BACKUP_MARKER
      const state = managed ? await getCloudflareBackupState(env, backupName) : null
      // Existing backups predate lifecycle sidecars. Treat them as finalized
      // for backward compatibility; a new managed manifest without its
      // sidecar is copying/unfinished and can never evict a known-good backup.
      const status = managed ? (state?.status || 'copying') : 'finalized'
      items.push({
        key: object.key,
        name,
        size: object.size,
        uploaded: object.uploaded?.toISOString?.() || null,
        status,
        finalized: status === 'finalized',
        source: object.customMetadata?.source === 'scheduled' || object.customMetadata?.source === 'manual' ? object.customMetadata.source : null,
        scope: object.customMetadata?.scope === 'full' || object.customMetadata?.scope === 'section' ? object.customMetadata.scope : null,
        before: object.customMetadata?.scope === 'section' || object.customMetadata?.before === 'reset',
        manifestAssetsCurrent: !state?.manifestAssetsStale,
      })
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return items.sort((a, b) => String(b.uploaded || '').localeCompare(String(a.uploaded || '')))
}

// --- streaming backup writer ------------------------------------------
//
// The backup used to build ONE object holding every row of every table and
// then JSON.stringify it:
//
//   for (const table of BACKUP_TABLES) {
//     const result = await env.DB.prepare(`SELECT * FROM ...`).all()
//     tables[table] = { columns, rows }
//   }
//   await env.ASSETS.put(key, JSON.stringify(payload))
//
// On a real catalogue that is tens of thousands of rows -- products alone
// carry long multi-line descriptions -- held as JS objects AND again as one
// serialized string. A Worker has a hard 128MB ceiling, and this crossed it:
//
//   POST /api/system/reset-data - Exceeded Memory Limit
//   X [ERROR] Error: Worker exceeded memory limit.
//
// That is why EVERY reset failed, not just one mode: a fresh backup is a
// hard prerequisite in front of the delete, so the reset never got as far as
// deleting anything. Manual backups of a database this size were failing for
// the same reason.
//
// The output format is byte-for-byte the same JSON document, so restore and
// every existing backup file keep working -- only how it is produced
// changed. Two bounds:
//   - rows are read a page at a time (TABLE_PAGE_SIZE), never a whole table
//   - JSON is written into an R2 multipart upload in fixed-size parts, so
//     at most ~two parts (the one filling, the one uploading) are ever in
//     memory
const TABLE_PAGE_SIZE = 500

// R2 multipart rules (Cloudflare R2 docs, "Multipart upload" limits and
// error 10048 "All non-trailing parts must have the same length"):
//   - every part except the LAST must be exactly the same size -- not
//     merely >= the S3-style 5 MiB floor. Uploading "at least N bytes, plus
//     whatever string happened to push it over" therefore works only while
//     there is a single non-trailing part (<= 2 parts total) and fails at
//     complete() as soon as the document needs a third part. That is what
//     broke every scheduled backup once the export crossed ~12 MiB.
//   - part size min 5 MiB, max 5 GiB; at most 10,000 parts per upload
//     (8 MiB x 10,000 = 80 GiB of headroom, far beyond a D1 database).
// So the writer cuts the byte stream into parts of exactly R2_PART_BYTES
// and only the trailing part may be shorter. Exported for the pure test.
export const R2_PART_BYTES = 8 * 1024 * 1024

export class R2StreamWriter {
  private parts: R2UploadedPart[] = []
  // The part being filled. Sized to exactly one R2 part so a full buffer
  // IS the next part, byte for byte -- no join/slice of strings, which is
  // where the old writer lost the equal-size guarantee.
  private buffer = new Uint8Array(R2_PART_BYTES)
  private filled = 0
  private readonly encoder = new TextEncoder()

  constructor(private readonly upload: R2MultipartUpload) {}

  async write(text: string): Promise<void> {
    if (!text) return
    await this.writeBytes(this.encoder.encode(text))
  }

  async writeBytes(bytes: Uint8Array): Promise<void> {
    // Measured in BYTES, not characters -- R2's part size is bytes, and
    // this payload is full of non-ASCII (Khmer product names, currency
    // symbols) where the two differ by up to 3x. Copying into a byte
    // buffer (rather than counting bytes and joining strings) is what lets
    // a part boundary fall in the middle of a string, or even of a
    // multi-byte character, without changing any part's length.
    let offset = 0
    while (offset < bytes.byteLength) {
      const take = Math.min(R2_PART_BYTES - this.filled, bytes.byteLength - offset)
      this.buffer.set(bytes.subarray(offset, offset + take), this.filled)
      this.filled += take
      offset += take
      if (this.filled === R2_PART_BYTES) await this.flushFullPart()
    }
  }

  // Uploads the buffer as one exactly-R2_PART_BYTES part and starts a fresh
  // one. A new buffer is allocated rather than reused so the bytes handed to
  // uploadPart are never overwritten while the runtime may still hold them;
  // peak memory is therefore at most two parts.
  private async flushFullPart(): Promise<void> {
    const body = this.buffer
    this.buffer = new Uint8Array(R2_PART_BYTES)
    this.filled = 0
    await this.uploadPart(body)
  }

  private async uploadPart(body: Uint8Array): Promise<void> {
    const part = await this.upload.uploadPart(this.parts.length + 1, body)
    this.parts.push(part)
  }

  async finish(): Promise<void> {
    // The trailing part may be any size below R2_PART_BYTES, but a
    // zero-length trailing part is never uploaded: when the document ends
    // exactly on a part boundary the last full part already IS the trailing
    // part. (An entirely empty document -- nothing ever written -- completes
    // with no parts, exactly as the previous writer did; every caller writes
    // a header first, so that path is unreachable in practice.)
    if (this.filled > 0) {
      const body = this.buffer.subarray(0, this.filled)
      this.buffer = new Uint8Array(0)
      this.filled = 0
      await this.uploadPart(body)
    }
    await this.upload.complete(this.parts)
  }

  async abort(): Promise<void> {
    // Without this an interrupted run leaves an incomplete multipart upload
    // holding storage in the bucket indefinitely.
    try {
      await this.upload.abort()
    } catch (_) {
      // Nothing useful to do if the abort itself fails.
    }
  }
}

/** Pool object key -> upload time in ms (0 when the store reports none). */
async function listAssetPoolObjects(env: Env): Promise<Map<string, number>> {
  const objects = new Map<string, number>()
  let cursor: string | undefined
  do {
    const page = await env.ASSETS.list({ prefix: BACKUP_ASSET_POOL_PREFIX, cursor, limit: 1000 })
    for (const object of page.objects || []) {
      const uploadedMs = object.uploaded instanceof Date ? object.uploaded.getTime() : Date.parse(String(object.uploaded || ''))
      objects.set(object.key, Number.isFinite(uploadedMs) ? uploadedMs : 0)
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return objects
}

async function listAssetPoolKeys(env: Env): Promise<Set<string>> {
  return new Set((await listAssetPoolObjects(env)).keys())
}

/**
 * The one asset writer for the pool layout (queue first slice, no-queue fallback, queue continuation all call it).
 * The pool is listed once; an asset whose pool object already exists costs nothing (no get, no put). Only a missing
 * object is copied, and at most `copyCap` copies are attempted per call (each is a get + a put, the subrequest
 * budget the old per-slice cap protected); the walk stops there and the caller keeps the rest pending. Returns one
 * outcome per key walked, in order. When the source was replaced since it was listed, the pool name follows the bytes
 * actually read and the entry's etag/size are updated in place, so the sidecar always names what was copied. In that case
 * `onVersionChange` runs BEFORE the new object is written: the caller persists its sidecar, so the new version is pinned
 * against retention from the moment it exists, not only when the whole backup finishes.
 */
async function copyIntoAssetPool(
  env: Env,
  byKey: Map<string, AssetEntry>,
  keys: readonly string[],
  copyCap: number,
  onVersionChange?: () => Promise<void>,
): Promise<Array<{ key: string; ok: boolean }>> {
  const present = await listAssetPoolKeys(env)
  const outcomes: Array<{ key: string; ok: boolean }> = []
  let copies = 0
  for (const key of keys) {
    const asset = byKey.get(key)
    if (!asset) { outcomes.push({ key, ok: false }); continue }
    if (present.has(assetPoolKey(asset))) { outcomes.push({ key, ok: true }); continue }
    if (copies >= copyCap) break
    copies += 1
    try {
      const object = await env.ASSETS.get(key)
      if (!object) { outcomes.push({ key, ok: false }); continue }
      if (object.etag && object.etag !== asset.etag) {
        asset.etag = object.etag
        if (Number.isFinite(object.size)) asset.size = object.size
        await onVersionChange?.()
      }
      const destKey = assetPoolKey(asset)
      if (present.has(destKey)) {
        await object.body?.cancel().catch(() => {})
      } else {
        const contentType = object.httpMetadata?.contentType
        await env.ASSETS.put(destKey, object.body, contentType ? { httpMetadata: { contentType } } : undefined)
        present.add(destKey)
      }
      outcomes.push({ key, ok: true })
    } catch (_) {
      outcomes.push({ key, ok: false })
    }
  }
  return outcomes
}

/**
 * A set may finalize only when every asset it names is present in the pool NOW. A copied key was counted as copied because
 * its pool object existed when the pool was listed; a prune running in another invocation can delete it afterwards (it
 * had not yet seen this set's sidecar). So before finalizing, the pool is listed again and every copied key whose pool
 * object is gone moves back to pending (copied again from uploads/ by the next slice). A key that keeps vanishing or whose
 * source is gone too runs out of attempts and lands in failedKeys: the set is then 'failed', never a finalized lie.
 * Returns how many keys were moved back.
 */
async function demoteMissingPoolCopies(
  env: Env,
  state: Pick<BackupLifecycleState, 'assets' | 'copiedKeys' | 'pendingKeys' | 'failedKeys' | 'attempts'>,
): Promise<number> {
  if (!state.copiedKeys.length) return 0
  const present = await listAssetPoolKeys(env)
  const byKey = new Map<string, AssetEntry>(state.assets.map((asset) => [asset.key, asset]))
  const kept: string[] = []
  let moved = 0
  for (const key of state.copiedKeys) {
    const asset = byKey.get(key)
    if (asset && present.has(assetPoolKey(asset))) { kept.push(key); continue }
    moved += 1
    state.attempts[key] = (state.attempts[key] || 0) + 1
    if (state.attempts[key] < MAX_ASSET_COPY_ATTEMPTS) state.pendingKeys.push(key)
    else state.failedKeys.push(key)
  }
  if (moved) state.copiedKeys = kept
  return moved
}

/**
 * Same interface as R2StreamWriter, but the document is gzip-compressed on its way into the multipart parts. The JSON
 * manifest is the whole database as text (repetitive keys and values), so it compresses several-fold. Streaming:
 * CompressionStream is fed row by row and its output is cut into the equal-size R2 parts by the inner writer, so memory
 * stays at the inner writer's two parts. If the part upload fails, the failure is surfaced to the next write instead of
 * leaving the compressor's backpressure waiting forever.
 */
export class GzipStreamWriter {
  private readonly compressor = new CompressionStream('gzip')
  private readonly input = this.compressor.writable.getWriter()
  private readonly pump: Promise<void>
  private pumpFailed = false
  private readonly encoder = new TextEncoder()

  constructor(private readonly inner: R2StreamWriter) {
    this.pump = (async () => {
      const reader = this.compressor.readable.getReader()
      try {
        for (;;) {
          const next = await reader.read()
          if (next.done) break
          await this.inner.writeBytes(next.value)
        }
      } catch (error) {
        this.pumpFailed = true
        await reader.cancel(error).catch(() => {}) // errors the writable side so a blocked write() rejects
        throw error
      }
    })()
    this.pump.catch(() => {}) // observed by finish()/abort()/write()
  }

  async write(text: string): Promise<void> {
    if (!text) return
    if (this.pumpFailed) await this.pump
    await this.input.write(this.encoder.encode(text))
  }

  async finish(): Promise<void> {
    await this.input.close()
    await this.pump
    await this.inner.finish()
  }

  async abort(): Promise<void> {
    await this.input.abort().catch(() => {})
    await this.pump.catch(() => {})
    await this.inner.abort()
  }
}

// Gzip the manifest on the paid tier (getPlanLimits(env).backupManifestGzip) when the runtime has
// CompressionStream. Restore, validate and the Drive stage read both forms either way (gunzipIfCompressed sniffs the bytes).
function backupManifestGzip(env: Env): boolean {
  return getPlanLimits(env).backupManifestGzip && typeof CompressionStream === 'function'
}

export async function createCloudflareBackup(env: Env, source: 'manual' | 'scheduled' = 'manual') {
  return writeBackupDocument(env, { tables: BACKUP_TABLES, includeAssets: true, source })
}

// A copying set whose sidecar has not moved for this long is no longer being worked on.
const BACKUP_COPY_QUIET_MS = 15 * 60 * 1000

/**
 * The full backup a reset must have before it deletes anything, pictures included. `ready` false: change nothing and ask
 * again. A set still copying is waited for; a new one then finds its pictures already copied, and holds today's rows.
 */
export async function createBackupForReset(env: Env): Promise<{ ready: boolean; copied: number; total: number; key?: string }> {
  const copying = (await listCloudflareBackups(env)).find((item) => item.status === 'copying' && item.scope !== 'section')
  const state = copying ? await getCloudflareBackupState(env, copying.name.replace(/\.json$/, '')) : null
  if (state && Date.now() - Date.parse(state.updatedAt) < BACKUP_COPY_QUIET_MS) {
    return { ready: false, copied: state.copiedKeys.length, total: state.assets.length }
  }
  const backup = await writeBackupDocument(env, { tables: BACKUP_TABLES, includeAssets: true, source: 'manual', before: 'reset' })
  return { ready: backup.status === 'finalized', copied: backup.summary.assetsBackedUp, total: backup.summary.assetCount, key: backup.key }
}

/**
 * The set's marks, read a page at a time like a table: a shop with points on has a mark for every sale. Each page is a part of
 * its own, `marks`, `marks2`, ..., since a reader takes a top-level value in whole. Returns how many the set holds. A page that
 * fails does not lose the backup: a last `"marks":null` says that the set has none, and the answer is null.
 */
async function writeMarks(env: Env, writer: { write(text: string): Promise<void> }): Promise<number | null> {
  let after = '', count = 0
  for (let part = 1; ; part += 1) {
    let rows: { key: string; value: string }[], text: string
    try {
      const page = await env.DB.prepare(MARKS_PAGE_SQL).bind(after, after, TABLE_PAGE_SIZE).all<{ key: string; value: string }>()
      countRawRows(page)
      rows = page.results || []
      text = `"marks${part > 1 ? part : ''}":${JSON.stringify(Object.fromEntries(rows.map((row) => [row.key, row.value])))},`
    } catch {
      console.error('[backup] the marks could not be read: this set has none')
      if (part > 1) await writer.write('"marks":null,')
      return null
    }
    await writer.write(text)
    count += rows.length
    if (rows.length < TABLE_PAGE_SIZE) return count
    after = rows[rows.length - 1].key
  }
}

/**
 * The one backup writer. Streams the manifest straight to R2 a page at a
 * time, so no table is ever fully resident in the Worker's memory and the
 * document is never assembled as a single string.
 *
 * `tables` is what makes a scoped backup possible: pass every BACKUP_TABLE
 * for a full backup, or just the tables a reset is about to delete for a
 * scoped one. `includeAssets` covers the other half of the cost -- listing
 * and byte-copying R2 objects -- which only a full backup needs.
 *
 * Both scopes go through this function on purpose. The scoped backup used
 * to be a separate, simpler implementation that read whole tables with a
 * bare `SELECT *` and JSON.stringify'd them in memory; that was fine for
 * the 1-2 tiny tables it was written for, and would have reintroduced the
 * original out-of-memory failure the moment it was pointed at `products`.
 */
async function writeBackupDocument(
  env: Env,
  options: { tables: readonly string[]; includeAssets: boolean; source: 'manual' | 'scheduled'; before?: 'reset' },
) {
  const { tables, includeAssets, source, before } = options
  const createdAt = new Date().toISOString()
  let rowCount = 0
  let tableCount = 0
  let marks: number | null | undefined

  const assets = includeAssets ? await listAssets(env) : []
  const backupName = `business-os-cloudflare-${stamp(new Date(createdAt))}`
  const assetsPrefix = BACKUP_ASSET_POOL_PREFIX
  const key = `${CLOUDFLARE_BACKUP_PREFIX}${backupName}.json`

  let copiedKeys: string[] = []
  const pendingKeys: string[] = []
  const failedKeys: string[] = []
  const attempts: Record<string, number> = {}
  let assetCopyProgress: BackupPayload['r2']['assetCopyProgress']
  let earlyState: BackupLifecycleState | null = null

  if (!includeAssets) {
    // A scoped backup lists and copies nothing from R2. Skipping the
    // bucket listAssets() call and the per-asset get()+put() pairs is
    // itself a meaningful part of the CPU and subrequest cost a scoped
    // backup exists to avoid, and none of the tables a scoped backup
    // covers owns an R2 object that the manifest would need.
    assetCopyProgress = { nextIndex: 0, complete: true }
  } else {
    // The sidecar is written BEFORE any byte moves: from this moment the backup's references pin its pool objects
    // against retention, so a prune running in another invocation cannot delete one we are about to reuse.
    earlyState = {
      format: BACKUP_LIFECYCLE_FORMAT, version: BACKUP_LIFECYCLE_VERSION, backupName, manifestKey: key, createdAt, updatedAt: createdAt,
      source, status: 'copying', assetsPrefix, assetLayout: ASSET_LAYOUT_POOL, assets, copiedKeys: [], pendingKeys: assets.map((asset) => asset.key), failedKeys: [], attempts: {},
    }
    await putBackupState(env, earlyState)
  }
  // The early sidecar shares the asset entries with the copy helper, so re-writing it pins a version the copy just found.
  const pinChangedVersion = async () => { if (earlyState) await putBackupState(env, earlyState) }
  const byKey = new Map<string, AssetEntry>(assets.map((asset) => [asset.key, asset]))

  if (!includeAssets) {
    // (see above: a scoped backup copies nothing)
  } else if (env.BACKUP_QUEUE) {
    // Queue-driven path (Part 122): copy the first cap's worth against a
    // snapshot of `assets` fixed at the top of THIS run (not the no-queue
    // fallback's cross-run rotating cursor below -- that cursor is only
    // meaningful when there's no queue to keep resuming the SAME run).
    // If more remain, enqueue a continuation message so a later Worker
    // invocation (handleBackupQueue -> continueCloudflareBackupAssetCopy)
    // picks up right where this run left off, and so on until the whole
    // snapshot is covered -- no repeated manual "Backup now" clicks
    // needed to reach full asset coverage.
    // Tier-aware cap. Each asset here is an R2 get() + put() = 2 subrequests,
    // and Free allows 50 external subrequests per invocation -- so the Paid
    // 100 (~200 subrequests) has to fall back to 20 (~40) on Free or the
    // continuation dies mid-slice. The module-level export keeps its Paid
    // value; see lib/planTier.ts's maxAssetsPerBackup.
    // Pool: assets already in the pool cost nothing here; the cap bounds the COPIES (get + put) of this slice.
    const walked = await copyIntoAssetPool(env, byKey, assets.map((asset) => asset.key), getPlanLimits(env).maxAssetsPerBackup, pinChangedVersion)
    for (const outcome of walked) {
      attempts[outcome.key] = 1
      if (outcome.ok) copiedKeys.push(outcome.key)
      else pendingKeys.push(outcome.key)
    }
    pendingKeys.push(...assets.slice(walked.length).map((asset) => asset.key))
    const nextIndex = walked.length
    const complete = pendingKeys.length === 0
    assetCopyProgress = { nextIndex, complete }
  } else {
    // No-queue fallback -- byte-for-byte the original Part 48 behavior.
    // Which N assets get copied resumes from the persisted cross-run
    // cursor (see its comment above) so repeated manually-triggered runs
    // still make real progress across the whole catalog instead of
    // repeatedly copying the same first 40.
    const priorCursor = await getAssetCopyCursor(env)
    const toCopy = selectAssetsToCopy(assets, priorCursor, getPlanLimits(env).maxAssetsPerBackup)
    // Best-effort per asset: one bad/missing object does not abort the backup.
    await copyIntoAssetPool(env, byKey, toCopy.map((asset) => asset.key), toCopy.length, pinChangedVersion)
    // Copies made by earlier runs count too, or more pictures than one run copies would never make a complete set.
    const pooled = await listAssetPoolKeys(env)
    copiedKeys = assets.filter((asset) => pooled.has(assetPoolKey(asset))).map((asset) => asset.key)
    // Advance the cursor to the end of this run's slice regardless of any
    // individual copy failures above -- a permanently-broken object
    // shouldn't wedge every future run into retrying it forever instead of
    // making progress through the rest of the catalog.
    if (toCopy.length) await setAssetCopyCursor(env, toCopy[toCopy.length - 1].key)
  }

  const format = 'business-os-cloudflare-backup'

  const gzip = backupManifestGzip(env)
  const upload = await env.ASSETS.createMultipartUpload(key, {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    // scope tells a full backup (every table + assets) from a section backup (a reset's or repair's pre-backup: a few tables,
    // no assets). The daily schedule counts only full ones.
    customMetadata: { source, scope: includeAssets ? 'full' : 'section', createdAt, format, lifecycle: MANAGED_BACKUP_MARKER, ...(before ? { before } : {}), ...(gzip ? { encoding: 'gzip' } : {}) },
  })
  const writer = gzip ? new GzipStreamWriter(new R2StreamWriter(upload)) : new R2StreamWriter(upload)

  try {
    // Same document as before, emitted in order rather than assembled.
    await writer.write(`{"format":${JSON.stringify(format)},"formatVersion":1,`)
    await writer.write(`"createdAt":${JSON.stringify(createdAt)},`)
    if (isWholeSet(new Set(tables))) marks = await writeMarks(env, writer)
    await writer.write(`"source":${JSON.stringify(source)},`)
    await writer.write('"runtime":"cloudflare-workers","tables":{')

    const existing = await presentTableNames(env, [...tables, 'd1_migrations'])
    const presentTables = tables.filter((table) => existing.has(table))
    const upperBounds = await captureRowidUpperBounds(env, presentTables)

    for (const table of presentTables) {
      const columns = await tableColumns(env, table)
      let cursorAlias = '__bos_rowid'
      while (columns.includes(cursorAlias)) cursorAlias += '_'
      await writer.write(`${tableCount ? ',' : ''}${JSON.stringify(table)}:{"columns":${JSON.stringify(columns)},"rows":[`)
      tableCount += 1

      // A rowid seek avoids re-reading earlier pages; the bound excludes later inserts.
      const upper = upperBounds.get(table)!
      let after: number | null = null
      let rowsInTable = 0
      while (upper !== null) {
        const select = `SELECT rowid AS ${qid(cursorAlias)}, * FROM ${qid(table)}`
        const statement: D1PreparedStatement = after === null
          ? env.DB.prepare(`${select} WHERE rowid <= ? ORDER BY rowid LIMIT ?`).bind(upper, TABLE_PAGE_SIZE)
          : env.DB.prepare(`${select} WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`).bind(after, upper, TABLE_PAGE_SIZE)
        const page = await statement.all<Record<string, unknown>>()
        countRawRows(page)
        const rows = page.results || []
        if (!rows.length) break
        for (const row of rows) {
          const { [cursorAlias]: cursor, ...values } = row
          if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor > upper || (after !== null && cursor <= after)) {
            throw new Error(`Invalid backup row cursor: ${table}`)
          }
          after = cursor
          await writer.write(`${rowsInTable ? ',' : ''}${JSON.stringify(values)}`)
          rowsInTable += 1
        }
        if (rows.length < TABLE_PAGE_SIZE) break
      }
      rowCount += rowsInTable
      await writer.write(']}')
    }

    await writer.write('},"r2":')
    await writer.write(JSON.stringify({ bucket: 'business-os-assets-apac', assets, assetsPrefix, ...(includeAssets ? { assetLayout: ASSET_LAYOUT_POOL } : {}), copiedKeys, assetCopyProgress }))
    await writer.write(',"summary":')
    await writer.write(JSON.stringify({
      tableCount,
      rowCount,
      assetCount: assets.length,
      assetsBackedUp: copiedKeys.length,
      assetsSkipped: Math.max(0, assets.length - copiedKeys.length),
      schemaMigration: await latestAppliedMigration(env, existing),
      marks,
    }))
    await writer.write('}')
    await writer.finish()
  } catch (error) {
    await writer.abort()
    throw error
  }

  // Lifecycle lives in a small sidecar. Continuation workers update only
  // this document, never parse/rewrite the potentially huge database
  // manifest. This is also the source of truth for finalized retention.
  // Re-verify the pool before the set can be called complete (see demoteMissingPoolCopies). A key moved back is copied again by
  // the continuation (queue) or leaves the set 'partial' (no queue), never finalized while a named object is gone.
  const verification = { assets, copiedKeys, pendingKeys, failedKeys, attempts }
  if (includeAssets && copiedKeys.length) await demoteMissingPoolCopies(env, verification)
  const status: BackupLifecycleState['status'] = !includeAssets || verification.copiedKeys.length === assets.length
    ? 'finalized'
    : failedKeys.length && !pendingKeys.length
      ? 'failed'
      : env.BACKUP_QUEUE
        ? 'copying'
        : 'partial'
  copiedKeys = verification.copiedKeys
  const lifecycle: BackupLifecycleState = {
    format: BACKUP_LIFECYCLE_FORMAT,
    version: BACKUP_LIFECYCLE_VERSION,
    backupName,
    manifestKey: key,
    createdAt,
    updatedAt: createdAt,
    finalizedAt: status === 'finalized' ? new Date().toISOString() : undefined,
    source,
    status,
    assetsPrefix,
    ...(includeAssets ? { assetLayout: ASSET_LAYOUT_POOL } : {}),
    assets,
    copiedKeys,
    pendingKeys,
    failedKeys,
    attempts,
  }
  await putBackupState(env, lifecycle)

  // Enqueue only AFTER both the manifest and lifecycle state are durable.
  // Previously the queue send happened first, so a fast consumer could see
  // no manifest, acknowledge the message as a no-op and strand the backup.
  if (status === 'copying' && env.BACKUP_QUEUE) {
    await env.BACKUP_QUEUE.send({ kind: 'backup-continue', backupName, nextIndex: copiedKeys.length } satisfies BackupQueueMessage)
  }

  const summary = {
    tableCount,
    rowCount,
    assetCount: assets.length,
    assetsBackedUp: copiedKeys.length,
    assetsSkipped: Math.max(0, assets.length - copiedKeys.length),
    marks,
  }
  return { key, name: key.slice(CLOUDFLARE_BACKUP_PREFIX.length), createdAt, status, summary }
}

// Scoped backup: dumps ONLY the tables a given reset is about to delete,
// with no R2 asset listing or copying at all.
//
// It exists because the full createCloudflareBackup above -- a pass over
// all ~34 BACKUP_TABLES (sales, sale_items, inventory_movements,
// audit_logs, ...) plus a full bucket listAssets() -- was being run
// synchronously in front of resets that only touch a few tables, and on a
// store with real history that genuinely exceeded the Worker's CPU-time
// limit: the backup meant to make the reset SAFE was what crashed it.
// Reported first for /reset-section, then again for /reset-data's
// products mode ("Exceeded CPU Limit", whole request failing, no data
// changed).
//
// `restoreCloudflareBackup` above already deletes+restores only whichever
// tables are present in `payload.tables` and treats `r2.copiedKeys`/
// `assetsPrefix` as optional, so a manifest with a subset of tables and an
// empty asset list uses the same restore code path. The dependency preflight
// must also pass: a partial sales/stock snapshot without its replay history
// cannot safely replace a newer live database. Same manifest format/prefix
// as a full backup, so it still lists in `listCloudflareBackups`.
//
// The caller is responsible for passing EVERY table its reset will delete.
// When any sales/replay table is requested, the section is widened to the
// complete restore bundle because those application-level generation links
// cannot be restored independently. The reset's delete scope remains narrow.
export async function createSectionBackup(env: Env, tables: readonly string[], source: 'manual' | 'scheduled' = 'manual') {
  const requested = restoreSafeSectionTables(tables)
  const ordered = BACKUP_TABLES.filter((table) => requested.has(table))
  return writeBackupDocument(env, { tables: ordered, includeAssets: false, source })
}

// Queue consumer entry point (called from queue.ts's handleBackupQueue for
// each 'backup-continue' message). Copies the next free-plan-safe slice from
// the lifecycle sidecar's fixed asset snapshot, updates only that small
// sidecar, and re-enqueues itself until finished. The large DB manifest stays
// immutable.
export async function continueCloudflareBackupAssetCopy(env: Env, backupName: string, _nextIndex?: number) {
  const key = `${CLOUDFLARE_BACKUP_PREFIX}${backupName}.json`
  const manifest = await env.ASSETS.head(key)
  if (!manifest) {
    return { key, skipped: true, reason: 'manifest-not-found' as const }
  }
  const state = await getCloudflareBackupState(env, backupName)
  // Never fall back to object.json() on the full manifest: that was the
  // memory bug this sidecar exists to remove. A pre-sidecar continuation
  // remains an honest partial legacy backup and cannot evict finalized ones.
  if (!state) return { key, skipped: true, reason: 'state-not-found' as const }
  if (state.status === 'finalized') {
    return { key, skipped: true, reason: 'already-complete' as const, status: state.status }
  }
  if (state.status === 'failed' || state.status === 'partial') {
    return { key, skipped: true, reason: 'not-resumable' as const, status: state.status }
  }

  // A set with nothing pending is about to finalize: confirm its pool objects still exist first (a concurrent prune may have
  // removed one it had counted as copied). Anything missing goes back to pending and is copied below.
  if (!state.pendingKeys.length && state.assetLayout === ASSET_LAYOUT_POOL && !state.failedKeys.length) {
    await demoteMissingPoolCopies(env, state)
  }
  if (!state.pendingKeys.length) {
    state.status = state.failedKeys.length ? 'failed' : 'finalized'
    if (state.status === 'finalized') state.finalizedAt = new Date().toISOString()
    await putBackupState(env, state)
    await syncLinkedBackupJob(env, state)
    if (state.status === 'finalized') await pruneCloudflareBackups(env, CLOUDFLARE_BACKUP_KEEP)
    return { key, skipped: false as const, complete: true, status: state.status }
  }

  const copied = new Set(state.copiedKeys)
  const cap = getPlanLimits(env).maxAssetsPerBackup
  let walked: Array<{ key: string; ok: boolean }>
  if (state.assetLayout === ASSET_LAYOUT_POOL) {
    // Pool layout: assets already pooled are free, so a slice may walk far more than `cap` keys; only copies are capped.
    walked = await copyIntoAssetPool(env, new Map<string, AssetEntry>(state.assets.map((asset) => [asset.key, asset])), state.pendingKeys, cap, () => {
      state.manifestAssetsStale = true
      return putBackupState(env, state)
    })
  } else {
    // A set started before the pool existed finishes in its own per-backup folder.
    walked = []
    for (const assetKey of state.pendingKeys.slice(0, cap)) {
      try {
        const destKey = `${state.assetsPrefix}${assetKey.replace(/^uploads\//, '')}`
        walked.push({ key: assetKey, ok: await copyObject(env.ASSETS, assetKey, destKey) })
      } catch (_) {
        walked.push({ key: assetKey, ok: false })
      }
    }
  }
  const remaining = state.pendingKeys.slice(walked.length)
  for (const { key: assetKey, ok } of walked) {
    state.attempts[assetKey] = (state.attempts[assetKey] || 0) + 1
    if (ok) {
      copied.add(assetKey)
    } else if (state.attempts[assetKey] < MAX_ASSET_COPY_ATTEMPTS) {
      remaining.push(assetKey)
    } else {
      state.failedKeys.push(assetKey)
    }
  }

  state.copiedKeys = [...copied]
  state.pendingKeys = remaining
  if (!remaining.length && state.assetLayout === ASSET_LAYOUT_POOL && !state.failedKeys.length) await demoteMissingPoolCopies(env, state)
  const complete = state.pendingKeys.length === 0
  if (complete) {
    state.status = state.failedKeys.length ? 'failed' : 'finalized'
    if (state.status === 'finalized') state.finalizedAt = new Date().toISOString()
  }
  await putBackupState(env, state)
  await syncLinkedBackupJob(env, state)

  if (!complete && env.BACKUP_QUEUE) {
    await env.BACKUP_QUEUE.send({ kind: 'backup-continue', backupName, nextIndex: state.copiedKeys.length } satisfies BackupQueueMessage)
  } else if (state.status === 'finalized') {
    // Retention happens at finalization, not at manifest creation. Until
    // this point the new backup is not allowed to displace either of the
    // two known-good finalized backups.
    await pruneCloudflareBackups(env, CLOUDFLARE_BACKUP_KEEP)
  }

  return {
    key,
    skipped: false as const,
    nextIndex: state.copiedKeys.length,
    complete,
    status: state.status,
    assetsBackedUp: state.copiedKeys.length,
    assetsFailed: state.failedKeys.length,
  }
}

async function deleteBackupSet(env: Env, key: string): Promise<void> {
  // Delete the FOLDER (assets/ + state.json) BEFORE the manifest. The old
  // order deleted the manifest first and, if listObjects then failed, left
  // the whole <name>/assets/ folder behind with no manifest -- and because
  // listCloudflareBackups only enumerates top-level .json manifests, that
  // folder became permanently invisible to every future prune. On production
  // this stranded 21 backup folders (~220 MB). Folder-first means: if the
  // folder listing/delete fails, the manifest survives so the set stays fully
  // listable and is retried next prune; a manifest left without its folder is
  // harmless and self-heals (next prune lists an empty folder and drops it).
  // pruneOrphanedBackupFolders() below is the backstop for any that slipped
  // through under the old code.
  try {
    const objects = await listObjects(env.ASSETS, `${key.replace(/\.json$/, '')}/`)
    const folderKeys = objects.map((object) => object.key)
    for (let offset = 0; offset < folderKeys.length; offset += 500) {
      await env.ASSETS.delete(folderKeys.slice(offset, offset + 500))
    }
  } catch (_) {
    // Listing the folder failed -- leave the manifest in place so the set
    // stays reachable and is retried next prune. Do NOT orphan the folder.
    return
  }
  await env.ASSETS.delete(key)
}

/** Takes away a backup made just now that turned out not to be one: nothing was deleted after it, and in the list it would look like a good one. */
export async function discardBackup(env: Env, key: string): Promise<void> {
  try { await deleteBackupSet(env, key) } catch (error) { console.error('[backup] a refused backup could not be taken away', key, (error as Error)?.message || error) }
}

// `keep` is the newest-N for MANUAL (and unstamped legacy) backups; scheduled backups have their own pool,
// getPlanLimits(env).scheduledBackupKeep (7 daily, owner 13 Nov 2026), so a manual "Back up now" can never
// evict the week of daily backups and a daily one can never evict the manual pair. The sets made by themselves before
// a restore, a reset or a repair are a third pool with an age: the last one before a mistake must not be pushed out by
// trying again. The newest full set is never removed.
export async function pruneCloudflareBackups(env: Env, keep = CLOUDFLARE_BACKUP_KEEP, keepScheduled = getPlanLimits(env).scheduledBackupKeep) {
  const backups = await listCloudflareBackups(env)
  const finalized = backups.filter((item) => item.finalized)
  const full = finalized.filter((item) => item.scope !== 'section')
  const byHand = full.filter((item) => !item.before)
  const youngest = Date.now() - CLOUDFLARE_BACKUP_BEFORE_DAYS * 24 * 60 * 60 * 1000
  const evicted = [
    ...byHand.filter((item) => item.source !== 'scheduled').slice(Math.max(0, keep)),
    ...byHand.filter((item) => item.source === 'scheduled').slice(Math.max(0, keepScheduled)),
    ...finalized.filter((item) => item.before).slice(CLOUDFLARE_BACKUP_SECTION_KEEP).filter((item) => item.uploaded !== null && Date.parse(item.uploaded) < youngest),
  ].filter((item) => item !== full[0])
  const incomplete = backups.filter((item) => !item.finalized)
  const removed: string[] = []
  const staleRemoved: string[] = []

  // Only finalized backups count toward the retention promise. A new
  // copying/partial/failed set cannot evict either known-good backup.
  for (const item of evicted) {
    await deleteBackupSet(env, item.key)
    removed.push(item.key)
  }

  // Incomplete artifacts are a separate lifecycle, not retained backups.
  // Give active queue work a full day, then remove stale/failed/partial sets
  // so they cannot become the unexplained R2 growth reported by the user.
  for (const item of incomplete) {
    const uploadedMs = item.uploaded ? Date.parse(item.uploaded) : 0
    if (!uploadedMs || Date.now() - uploadedMs < STALE_BACKUP_MS) continue
    await deleteBackupSet(env, item.key)
    staleRemoved.push(item.key)
  }

  // Backstop: sweep backup FOLDERS whose manifest is gone. listCloudflareBackups
  // (and therefore everything above) only enumerates top-level <name>.json
  // manifests, so a <name>/assets/ folder left without its manifest -- by the
  // old delete order, a listObjects hiccup, or any partial delete -- is
  // invisible to normal retention and accumulates one set every backup forever.
  // This catches them by prefix instead of trusting the manifest list.
  let orphanRemoved: string[] = []
  try {
    orphanRemoved = await pruneOrphanedBackupFolders(env)
  } catch (error) {
    console.error('[backup] orphan-folder sweep failed', error)
  }

  // Shared asset pool: last, after every set that is going away has taken its sidecar with it.
  let poolRemoved = 0
  let poolSweepSkipped: string | undefined
  try {
    const swept = await sweepAssetPool(env)
    poolRemoved = swept.removed
    poolSweepSkipped = swept.skipped
  } catch (error) {
    poolSweepSkipped = 'error'
    console.error('[backup] asset pool sweep failed', error)
  }

  return {
    kept: finalized.filter((item) => !evicted.includes(item)),
    removed,
    incomplete: incomplete.filter((item) => !staleRemoved.includes(item.key)),
    staleRemoved,
    orphanRemoved,
    poolRemoved,
    ...(poolSweepSkipped ? { poolSweepSkipped } : {}),
  }
}

/**
 * Deletes pool objects that NO surviving backup references. A reference is any asset entry in the sidecar (state.json)
 * of any backup folder that still exists, finalized or not: a set still copying, a set whose manifest is not written
 * yet (its sidecar comes first) and a set whose delete failed all keep pinning what they name. The sweep is skipped
 * (never guessed) when a backup that should have a sidecar has none, or a sidecar cannot be read. Never touches
 * uploads/ or anything outside BACKUP_ASSET_POOL_PREFIX.
 */
async function listBackupSetNames(env: Env): Promise<{ manifestNames: Set<string>; names: Set<string> }> {
  const manifestNames = new Set<string>()
  const folderNames = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await env.ASSETS.list({ prefix: CLOUDFLARE_BACKUP_PREFIX, delimiter: '/', cursor, limit: 1000 })
    for (const object of page.objects || []) {
      const rest = object.key.slice(CLOUDFLARE_BACKUP_PREFIX.length)
      const slash = rest.indexOf('/')
      if (slash === -1) { if (rest.endsWith('.json')) manifestNames.add(rest.replace(/\.json$/, '')) } else folderNames.add(rest.slice(0, slash))
    }
    for (const prefix of (page as { delimitedPrefixes?: string[] }).delimitedPrefixes || []) {
      const rest = prefix.slice(CLOUDFLARE_BACKUP_PREFIX.length)
      if (rest.endsWith('/')) folderNames.add(rest.slice(0, -1))
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return { manifestNames, names: new Set<string>([...manifestNames, ...folderNames]) }
}

/**
 * The sweep read the sidecars first and deletes afterwards, so a backup that started in between (its sidecar was not
 * visible) may name an object that was just deleted, and a set the sweep did read can rename itself to a doomed object
 * (a continuation reusing an older version). After the delete, EVERY set is re-checked: a deleted
 * object it names is put back from uploads/ when the source still has that exact version; a version the source no
 * longer has moves the key back to pending (the set is reopened and copies the current bytes), so no set stays finalized
 * while naming an object that is gone.
 */
async function repairSetsStartedDuringSweep(env: Env, doomed: ReadonlySet<string>): Promise<void> {
  const { names } = await listBackupSetNames(env)
  for (const name of names) {
    if (`${CLOUDFLARE_BACKUP_PREFIX}${name}`.startsWith(DRIVE_STAGED_BACKUP_PREFIX)) continue
    const state = await getCloudflareBackupState(env, name)
    if (!state || state.assetLayout !== ASSET_LAYOUT_POOL) continue
    const unrecoverable = new Set<string>()
    for (const asset of state.assets || []) {
      const poolKey = assetPoolKey(asset)
      if (!doomed.has(poolKey)) continue
      let restored = false
      try {
        const object = await env.ASSETS.get(asset.key)
        if (object && assetVersionToken({ key: asset.key, etag: object.etag }) === assetVersionToken(asset)) {
          const contentType = object.httpMetadata?.contentType
          await env.ASSETS.put(poolKey, object.body, contentType ? { httpMetadata: { contentType } } : undefined)
          restored = true
        } else await object?.body?.cancel().catch(() => {})
      } catch (_) { /* counted as unrecoverable below */ }
      if (!restored) unrecoverable.add(asset.key)
    }
    if (!unrecoverable.size) continue
    // Re-read: the set may have moved on while its objects were being put back.
    const fresh = await getCloudflareBackupState(env, name)
    if (!fresh) continue
    const lost = fresh.copiedKeys.filter((key) => unrecoverable.has(key))
    if (!lost.length) continue
    fresh.copiedKeys = fresh.copiedKeys.filter((key) => !unrecoverable.has(key))
    for (const key of lost) {
      fresh.attempts[key] = Math.min(fresh.attempts[key] || 0, MAX_ASSET_COPY_ATTEMPTS - 1)
      if (!fresh.pendingKeys.includes(key)) fresh.pendingKeys.push(key)
    }
    fresh.status = env.BACKUP_QUEUE ? 'copying' : 'partial'
    fresh.finalizedAt = undefined
    await putBackupState(env, fresh)
    if (env.BACKUP_QUEUE) await env.BACKUP_QUEUE.send({ kind: 'backup-continue', backupName: name, nextIndex: fresh.copiedKeys.length } satisfies BackupQueueMessage)
  }
}

async function sweepAssetPool(env: Env): Promise<{ removed: number; skipped?: string }> {
  const { manifestNames, names } = await listBackupSetNames(env)
  const pinned = new Set<string>()
  for (const name of names) {
    if (`${CLOUDFLARE_BACKUP_PREFIX}${name}`.startsWith(DRIVE_STAGED_BACKUP_PREFIX)) continue
    const state = await getCloudflareBackupState(env, name)
    if (!state) {
      // No readable sidecar. A legacy (pre-lifecycle) backup never used the pool; a managed one should have a sidecar.
      const manifest = manifestNames.has(name) ? await env.ASSETS.head(`${CLOUDFLARE_BACKUP_PREFIX}${name}.json`) : null
      if (manifest?.customMetadata?.lifecycle === MANAGED_BACKUP_MARKER) return { removed: 0, skipped: 'sidecar-missing' }
      continue
    }
    if (state.assetLayout !== ASSET_LAYOUT_POOL) continue
    for (const asset of state.assets || []) pinned.add(assetPoolKey(asset))
  }

  // An object younger than the grace is never deleted: it may be the copy an in-flight backup just made of a version no
  // sidecar names yet (an image overwritten in place while the set copies).
  const graceMs = getPlanLimits(env).backupPoolGraceHours * 60 * 60 * 1000
  const now = Date.now()
  const doomed: string[] = []
  for (const [poolKey, uploadedMs] of await listAssetPoolObjects(env)) {
    if (pinned.has(poolKey)) continue
    if (now - uploadedMs < graceMs) continue
    doomed.push(poolKey)
  }
  for (let offset = 0; offset < doomed.length; offset += 500) await env.ASSETS.delete(doomed.slice(offset, offset + 500))
  if (doomed.length) await repairSetsStartedDuringSweep(env, new Set(doomed))
  return { removed: doomed.length }
}

// Deletes backup FOLDERS (backups/cloudflare/<name>/…) that have no
// corresponding top-level <name>.json manifest. Such a folder cannot be
// restored (restore needs the manifest) and is unreachable by
// listCloudflareBackups/pruneCloudflareBackups, so nothing else ever removes
// it. That is NOT the order a live backup writes in any more: writeBackupDocument
// writes the folder's state.json sidecar FIRST (before any byte moves, so the set
// pins its pool objects), then copies assets, and only then the manifest. A live
// set therefore has a folder and no manifest for as long as its asset copy and
// manifest write take (minutes). Correctness rests on the grace window: a folder
// whose newest object is younger than ORPHAN_FOLDER_GRACE_MS (1 h) is never
// deleted, which is safe because one invocation (cron wall time 15 min) cannot
// keep a set manifest-less that long; a folder older than that with no manifest
// is a dead set.
async function pruneOrphanedBackupFolders(env: Env): Promise<string[]> {
  const ORPHAN_FOLDER_GRACE_MS = 60 * 60 * 1000 // 1h
  const manifests = new Set<string>()
  const folders = new Map<string, { keys: string[]; newestMs: number }>()
  let cursor: string | undefined
  do {
    const page = await env.ASSETS.list({ prefix: CLOUDFLARE_BACKUP_PREFIX, cursor, limit: 1000 })
    for (const object of page.objects || []) {
      const rest = object.key.slice(CLOUDFLARE_BACKUP_PREFIX.length)
      const slash = rest.indexOf('/')
      if (slash === -1) {
        if (rest.endsWith('.json')) manifests.add(rest.replace(/\.json$/, ''))
        continue
      }
      const name = rest.slice(0, slash)
      const entry = folders.get(name) || { keys: [], newestMs: 0 }
      entry.keys.push(object.key)
      const ms = object.uploaded?.getTime?.() || 0
      if (ms > entry.newestMs) entry.newestMs = ms
      folders.set(name, entry)
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)

  const removed: string[] = []
  for (const [name, entry] of folders) {
    if (manifests.has(name)) continue // has a manifest -> a known backup; normal retention owns it
    if (entry.newestMs && Date.now() - entry.newestMs < ORPHAN_FOLDER_GRACE_MS) continue // too fresh; guard the race
    for (let offset = 0; offset < entry.keys.length; offset += 500) {
      await env.ASSETS.delete(entry.keys.slice(offset, offset + 500))
    }
    removed.push(name)
  }
  return removed
}

/**
 * The scheduled backup runs once per Cambodia business date, at the first heavy
 * tick at or after the close hour (lib/backupSchedule.ts; the hour is
 * getPlanLimits(env).scheduledBackupAfterHourLocal). This is the R2 side of that
 * rule: it looks at what is actually stored, so a duplicate delivery of the heavy
 * cron, a retry, or a reset cron state can never take a second backup on one
 * date. `nowMs` and `create` are injectable for the tests only.
 */
export async function maybeRunScheduledBackup(env: Env, nowMs: number = Date.now(), create: typeof createCloudflareBackup = createCloudflareBackup, priorFailuresTonight = 0) {
  const backups = await listCloudflareBackups(env)
  const newestFinalized = backups.find((item) => item.finalized)
  const activeCopy = backups.find((item) => item.status === 'copying')
  const activeCopyMs = activeCopy?.uploaded ? Date.parse(activeCopy.uploaded) : 0

  // Retention runs FIRST, and unconditionally.
  //
  // It used to run only after a new backup was successfully created, which
  // meant it did not run at all in the two cases that matter most:
  //
  //   1. The skip path below returned early, so a cron visit that found a
  //      5-hour-old backup pruned nothing.
  //   2. createCloudflareBackup threw -- and it threw for a long time with
  //      "Exceeded Memory Limit" on a large database. Every one of those
  //      failures also silently skipped retention.
  //
  // The observable result was old backups piling up in R2 forever despite
  // CLOUDFLARE_BACKUP_KEEP being 2, quietly consuming the 10 GB free tier
  // and taking the copied-asset folders with them.
  //
  // Keeping the newest N is a decision about what is already stored; it does
  // not depend on whether today's backup succeeded, so it must not be gated
  // on that. Failing to prune must also never prevent a backup, hence the
  // catch: running low on retention is recoverable, having no backup is not.
  let retention: { kept: unknown[]; removed: string[] } | null = null
  try {
    retention = await pruneCloudflareBackups(env, CLOUDFLARE_BACKUP_KEEP)
  } catch (error) {
    console.error('[backup] retention pass failed', error)
  }

  // A full backup walks every backup table and lists the whole R2 bucket.
  // It is the single heaviest thing this cron does, and a cron trigger gets
  // the SAME 10 ms CPU budget as a request on the free plan -- it does not
  // run slowly there, it is killed partway through, and a backup killed
  // mid-write is worse than one that never started (the lifecycle sidecar is
  // left claiming a copy is in progress, which then blocks the next run
  // until STALE_BACKUP_MS elapses). Refuse explicitly instead.
  //
  // Deliberately placed AFTER the retention pass above: pruning old backups
  // is cheap, and it is what keeps R2 under the free tier's storage ceiling,
  // so it must keep running on both plans. Manual backups from the Backup
  // screen are also unaffected -- a person can watch one and retry it; an
  // unattended cron cannot.
  if (!getPlanLimits(env).scheduledBackupEnabled) {
    return {
      skipped: true,
      reason: 'scheduled-backup-unavailable-free',
      code: 'scheduled_backup_unavailable_free',
      latest: newestFinalized ?? null,
      retention,
    }
  }
  if (!planHasFeature(env, 'backup_auto')) {
    return {
      skipped: true,
      reason: 'scheduled-backup-not-in-plan',
      code: 'scheduled_backup_not_in_plan',
      latest: newestFinalized ?? null,
      retention,
      // With no grant held the plan is only PRODUCT_PLAN's word, so the night is not counted as done.
      ...(planWithoutGrant(env) ? { incomplete: true, pollOnly: true } : {}),
    }
  }
  if (activeCopyMs && nowMs - activeCopyMs < STALE_BACKUP_MS) {
    // incomplete: the visit is fine but tonight's backup is not finished, so the lane must not count the night as done.
    return { skipped: true, reason: 'backup-in-progress', incomplete: true, pollOnly: true, latest: activeCopy, retention }
  }
  const afterHourLocal = getPlanLimits(env).scheduledBackupAfterHourLocal
  const gate = scheduledBackupGate(nowMs, scheduledBackupCoverageMs(backups, afterHourLocal), afterHourLocal)
  if (!gate.due) {
    return { skipped: true, reason: gate.reason === 'already-today' ? 'recent-backup-exists' : 'before-close', latest: newestFinalized, retention }
  }
  // Sets that already ended failed/partial this business night. Each try is a full D1 read, so after the plan's allowance the
  // night is given up (a finished visit: the lane stops re-selecting it and the image audit gets the ticks); tomorrow starts fresh.
  // Visits that threw or were killed leave no set; the lane bounds those from the cron record (pickHeavyStepIndex).
  const night = scheduledBackupNightOf(nowMs, afterHourLocal)
  const failedTonight = backups.filter((item) => !item.finalized && item.status !== 'copying' && item.source === 'scheduled' && item.scope !== 'section'
    && !!item.uploaded && scheduledBackupNightOf(Date.parse(item.uploaded), afterHourLocal) === night).length
  // priorFailuresTonight: visits tonight that threw or were killed (the cron record's count); failed sets are only visible here.
  if (failedTonight + priorFailuresTonight >= getPlanLimits(env).scheduledBackupMaxAttemptsPerDay) {
    // failed: the night is given up, which the lane records as a failure (cron-health, the bell) instead of an OK visit.
    return { skipped: true, failed: true, reason: 'attempts-exhausted', failedTonight, priorFailuresTonight, latest: newestFinalized ?? null, retention }
  }
  const backup = await create(env, 'scheduled')
  // Second pass: the backup just written is now the newest, so this is what
  // drops what has become the (N+1)th.
  const finalRetention = await pruneCloudflareBackups(env, CLOUDFLARE_BACKUP_KEEP)
  // The set is only DONE once it is finalized. The asset copy runs on in the queue after create returns and can still end
  // failed (an upload deleted mid-copy fails the whole set), so a copying/partial/failed set is reported incomplete: the
  // lane keeps tonight open, and the next tick re-checks R2 (finalized: nothing to do; failed: take a new one).
  return { skipped: false, backup, retention: finalRetention, ...(backup.status === 'finalized' ? {} : { incomplete: true }), // a set still copying also spaces the next poll (pollOnly)
    ...(backup.status === 'copying' ? { pollOnly: true } : {}) }
}

function resolveBackupKey(source: string): string {
  const raw = String(source || '').trim()
  return raw.startsWith(CLOUDFLARE_BACKUP_PREFIX)
    ? raw
    : `${CLOUDFLARE_BACKUP_PREFIX}${raw.replace(/^\/+/, '')}`
}

/** Opens a fresh read stream over a backup object, or throws if it is gone. */
async function openBackupStream(env: Env, key: string): Promise<ReadableStream<Uint8Array>> {
  const object = await env.ASSETS.get(key)
  if (!object) throw new RestoreRefusedError(RESTORE_NOT_FOUND_CODE, RESTORE_NOT_FOUND_TEXT, { detail: key })
  // The writer stamps the format in customMetadata, so we can reject an
  // unsupported document without parsing it (the whole point of streaming).
  const format = object.customMetadata?.format
  if (format && format !== 'business-os-cloudflare-backup') throw unreadableSet('Unsupported backup format')
  if (!object.body) throw unreadableSet('Backup object has no body to stream')
  return object.body
}

type BackupSourceIdentity = Readonly<{ key: string; etag: string; version: string; size: number }>

// Capture identity from the SAME response as the bytes, not a racy HEAD.
// R2 version identifies an upload (including same-content replacement); it
// is not a historical-version selector. Never retry a failed pin unconditionally.
async function openPinnedBackupSource(env: Env, key: string, expected?: BackupSourceIdentity) {
  const object = expected
    ? await env.ASSETS.get(key, { onlyIf: { etagMatches: expected.etag } })
    : await env.ASSETS.get(key)
  const body = object && 'body' in object && object.body instanceof ReadableStream ? object.body : null
  try {
    if (!object && !expected) throw new RestoreRefusedError(RESTORE_NOT_FOUND_CODE, RESTORE_NOT_FOUND_TEXT, { detail: key })
    if (!object || !body) throw unreadableSet('Backup source is missing or changed')
    if (object.key !== key || typeof object.etag !== 'string' || !object.etag.trim()
      || typeof object.version !== 'string' || !object.version.trim()
      || !Number.isSafeInteger(object.size) || object.size <= 0) {
      throw unreadableSet('Backup source identity is unavailable')
    }
    const identity: BackupSourceIdentity = Object.freeze({ key, etag: object.etag, version: object.version, size: object.size })
    if (expected && (identity.key !== expected.key || identity.etag !== expected.etag
      || identity.version !== expected.version || identity.size !== expected.size)) {
      throw unreadableSet('Backup source changed after validation')
    }
    const format = object.customMetadata?.format
    if (format && format !== 'business-os-cloudflare-backup') throw unreadableSet('Unsupported backup format')
    return { identity, body }
  } catch (error) {
    await body?.cancel().catch(() => {})
    throw error
  }
}

// onProgress (optional): called at phase changes, table boundaries and every
// few row batches -- routes/backups.ts persists it into the maintenance
// flag's state so a crashed restore shows exactly where it died. Errors from
// the callback are deliberately not caught: if progress cannot be recorded,
// the restore's crash-visibility contract is already broken.
export type RestoreProgress = { phase: 'saving' | 'deleting' | 'inserting' | 'assets'; table?: string; rowsDone?: number; presentBackup?: string }
/** The data a restore is about to replace: back it up first or stop; back it up if that is possible; or leave it (a half-restored shop). */
export type PresentData = 'save' | 'save-if-possible' | 'leave'

// Replay snapshots and revision counters have application-level links that
// SQLite FKs cannot express. Restoring their sales/stock independently can
// leave a valid-looking undo action pointing at a different generation.
export const SALE_REPLAY_RESTORE_BUNDLE = [
  'pending_actions', 'branches', 'suppliers', 'file_assets', 'product_images',
  'products', 'product_batches', 'branch_stock', 'branch_batch_stock', 'damaged_stock_lots',
  'sales', 'sale_items', 'sale_item_batch_allocations', 'returns', 'return_items',
  'return_item_batch_allocations', 'fees', 'fee_operation_receipts', 'inventory_movements', 'action_history',
  'stock_lot_adjustment_operations',
  'undo_snapshots', 'sale_amendments', 'sale_write_revisions', 'sale_bulk_operations', 'sale_bulk_members',
  'sale_mutation_receipts', 'sale_mutation_members',
  'sale_incident_recovery_receipts', 'sale_incident_recovery_members',
  'sale_not_paid_stock_recovery_receipts', 'sale_not_paid_stock_recovery_members',
  'return_write_revisions', 'return_bulk_operations', 'return_bulk_members',
  'return_mutation_receipts',
  'return_create_receipts',
  // Product identity is part of the Sales replay graph. Include every F65
  // receipt that references products/history so a scoped Sales backup remains
  // restorable after reviewed conflict actions exist.
  'product_conflict_action_reviews', 'product_conflict_action_groups',
  'product_conflict_action_group_members', 'product_remove_operations',
  'product_conflict_merge_runs', 'product_conflict_merge_run_cases',
  'sale_record_events',
  'stock_session_revisions', 'stock_session_operations', 'stock_session_members',
  'transfer_operation_receipts', 'transfer_operation_members', 'stock_transfers',
] as const

// Bundle members a document may legitimately LACK: a backup taken before the table existed. A backup always
// carries them (the writer skips a table the database does not have yet); a restore of a document without
// one does not refuse, it CLEARS the live table, because its rows describe the sales the restore is rolling
// back. sale_payment_events (0271): after a Sales restore its rows would otherwise sit against sales whose
// payments_version has gone back to 0, and the next money write's opening:<sale_id> event would collide.
export const SALE_REPLAY_OPTIONAL_TABLES = ['sale_payment_events'] as const
/** Not a backup table (an alert log); a restore that rolls inventory_movements back clears it. See migration 0272. */
export const STOCK_CROSSING_ALERTS_TABLE = 'stock_crossing_alerts'

/**
 * Statements one restore transaction (permit + business statements + release) may hold. 300 is the size the import engine
 * already submits to production D1 as one db.batch() (D1_IMPORT_BATCH_CHUNK_SIZE in importEngine.ts). A db.batch() counts as ONE D1
 * call however many statements it holds, so the batch costs one of the invocation's calls (planTier.ts d1QueriesPerInvocation: 50 on
 * Free, 1,000 on Paid), not 300. It was 100, which a full restore's deletion plan met exactly
 * (one DELETE per BACKUP_TABLES entry, the products update, the stock_crossing_alerts clear, plus the two permit statements):
 * the next table added to BACKUP_TABLES made every full restore refuse at run time.
 */
export const RESTORE_TRANSACTION_MAX_STATEMENTS = 300
/** Business statements per restore transaction: the limit above less stockTransactionStatementCount's own overhead. */
export const RESTORE_DELETE_STATEMENTS_PER_TRANSACTION = RESTORE_TRANSACTION_MAX_STATEMENTS - stockTransactionStatementCount(0)

// ------------------------------------------------- what one restore run may do
// A restore is ONE invocation that deletes every row first and puts them back after. The platform ends an invocation at its call limit, and
// whatever was not put back by then is gone, with the shop locked. So the need is counted from the set before anything is held or
// deleted, and a set that does not fit is refused (RestoreTooLargeError).
/** Rows, and characters, per insert transaction; what one statement of it carries as one JSON list; insert transactions per progress write. */
const RESTORE_ROWS_PER_BATCH = 800
const RESTORE_CHARS_PER_BATCH = 2_000_000
const RESTORE_ROWS_PER_STATEMENT = 100
const RESTORE_CHARS_PER_STATEMENT = 500_000 // a bound value may take 2 MB, and a Khmer letter takes three bytes
const RESTORE_BATCHES_PER_PROGRESS = 10
/** A running restore shows a sign of life at least this often; lib/maintenance.ts RESTORE_SILENT_MS is twenty times as long. */
export const RESTORE_BEAT_MS = 30_000
/** Calls of the whole request that do not depend on the set: sign-in, password, hold, checks, what an older set removes or keeps, delete plan, audit, epoch, release, and a few of the middleware. */
export const RESTORE_FIXED_CALLS = 43
const RESTORE_CALLS_PER_TABLE = 2 // its progress, read and write
/** Put back in the same transaction that deletes them, so that a restore that stops never leaves a shop nobody can sign in to. */
const RESTORE_ACCOUNT_TABLES: readonly string[] = ['roles', 'users']
/** Never more than this, whatever the plan allows: more calls, or more pictures (two storage calls each), outlast the ten minutes the page waits. */
const RESTORE_RUN_MAX_CALLS = 1_000
/** Nor more rows, in the set or here now: one transaction deletes those that are here, and more has not been tried on a real database. */
const RESTORE_RUN_MAX_ROWS = 20_000
const RESTORE_RUN_MAX_PICTURES = 2_000
/** What the database counts as written for one row put in or taken out: the row and its index entries. A shop with many products, whose tables have the most indexes, came to 21.3 for a row deleted and put back on the local engine; the rest is room for a platform that also counts every index entry of a delete. */
const ROWS_WRITTEN_PER_ROW = 16
/** The part of a limit a run may plan with; the rest is for what cannot be counted ahead (signs of life, retries, middleware, the day's other work). */
const RUN_SHARE_PERCENT = 80

export type RestoreRunNeed = {
  tables: number; rows: number; pictures: number
  /** Rows that are here now, in the tables it replaces; at least as many as the set holds. */
  presentRows: number
  databaseCalls: number; allowedDatabaseCalls: number
  /** Against the rows the plan may write in one day. */
  writtenRows: number; allowedWrittenRows: number
  /** Everything the platform counts in one number: the restore, the backup of the present data before it, and a read and a write per picture. */
  serviceCalls: number; allowedServiceCalls: number
  fits: boolean
}

/** Calls of the backup a restore makes of the data it is about to replace: the columns and the pages of each table, and the file itself. */
const presentBackupCalls = (tables: number, rows: number): number => 10 + 2 * tables + Math.ceil(rows / TABLE_PAGE_SIZE)

/** SQLite cuts a text from a JSON list at the character NUL: a row with one is bound value by value. */
const holdsNul = (values: readonly unknown[]): boolean => values.some((value) => typeof value === 'string' && value.includes('\0'))
/** A row in a statement of its own weighs so much that a transaction never has more than 250 of them (RESTORE_TRANSACTION_MAX_STATEMENTS). */
const rowChars = (values: readonly unknown[]): number => Math.max(holdsNul(values) ? RESTORE_CHARS_PER_BATCH / 250 : 0,
  values.reduce<number>((sum, value) => sum + (typeof value === 'string' ? value.length : 8), 0))
export const batchIsFull = (rows: number, chars: number): boolean => rows >= RESTORE_ROWS_PER_BATCH || chars >= RESTORE_CHARS_PER_BATCH

/** SQLite reads a number of up to 15 digits from a text exactly, a longer one not always. Then it goes as two numbers whose sum is that number. */
const asTwo = (value: unknown): [number, number] | null => {
  if (typeof value !== 'number' || Number.isInteger(value)) return null
  const near = Number(value.toPrecision(15))
  return near === value ? null : [near, value - near]
}

/** Puts these rows in, in their order, with as few statements as they fit into. */
function insertStatements(env: Env, table: string, columns: readonly string[], rows: readonly unknown[][]): D1PreparedStatement[] {
  const into = `INSERT INTO ${qid(table)} (${columns.map(qid).join(', ')})`
  const statements: D1PreparedStatement[] = []
  let list: string[] = [], chars = 0
  const inTwo = new Set<number>() // columns with such a number in this list
  const read = (index: number): string => inTwo.has(index)
    ? `CASE json_type(value, '$[${index}]') WHEN 'array' THEN json_extract(value, '$[${index}][0]') + json_extract(value, '$[${index}][1]') ELSE json_extract(value, '$[${index}]') END`
    : `json_extract(value, '$[${index}]')`
  const close = () => {
    if (list.length) statements.push(env.DB.prepare(`${into} SELECT ${columns.map((_, index) => read(index)).join(', ')} FROM json_each(?) ORDER BY key`).bind(`[${list.join(',')}]`))
    list = []
    chars = 0
    inTwo.clear()
  }
  for (const values of rows) {
    const asked = values.map((value) => asTwo(value) ?? value), row = JSON.stringify(asked), size = row.length + 1
    if (holdsNul(values) || size > RESTORE_CHARS_PER_STATEMENT) {
      close()
      // sql-bound-params: bounded by construction, one parameter per column, and no table has near 100 columns.
      statements.push(env.DB.prepare(`${into} VALUES (${columns.map(() => '?').join(', ')})`).bind(...values))
      continue
    }
    if (list.length >= RESTORE_ROWS_PER_STATEMENT || chars + size > RESTORE_CHARS_PER_STATEMENT) close()
    asked.forEach((value, index) => { if (Array.isArray(value)) inTwo.add(index) })
    list.push(row)
    chars += size
  }
  close()
  return statements
}

/** What one restore of these tables (rows per table) needs, against what one run may use on the plan in force. `batchesOf`: insert transactions counted
 *  from the rows themselves, for tables with long texts. `present`: the rows here now; as many as the set holds when nobody says. */
export function restoreRunNeed(env: Env, tableRows: ReadonlyMap<string, number>, pictures = 0, batchesOf?: ReadonlyMap<string, number>, present?: number): RestoreRunNeed {
  let rows = 0
  let databaseCalls = RESTORE_FIXED_CALLS + 2 * Math.floor(tableRows.size / RESTORE_DELETE_STATEMENTS_PER_TRANSACTION)
  for (const [table, count] of tableRows) {
    const batches = Math.max(Math.ceil(count / RESTORE_ROWS_PER_BATCH), batchesOf?.get(table) ?? 0)
    rows += count
    databaseCalls += RESTORE_CALLS_PER_TABLE + 2 * batches + 2 * Math.floor(batches / RESTORE_BATCHES_PER_PROGRESS)
  }
  // A set from before the permission and organisation migrations rewrites its roles and accounts once more.
  databaseCalls += 2 * Math.ceil(((tableRows.get('roles') ?? 0) + (tableRows.get('users') ?? 0)) / PERMISSION_EXTRAS_CHUNK)
  const { serviceCallsPerInvocation, d1DailyRowsWritten } = getPlanLimits(env)
  const share = (limit: number) => Math.floor(limit * RUN_SHARE_PERCENT / 100)
  const allowedDatabaseCalls = share(Math.min(serviceCallsPerInvocation, RESTORE_RUN_MAX_CALLS))
  const allowedServiceCalls = share(serviceCallsPerInvocation)
  const allowedWrittenRows = share(d1DailyRowsWritten)
  // Never fewer than the set holds: when a restore stops, its own rows are the ones that are here, and running it again must not be too large then.
  const presentRows = Math.max(present ?? rows, rows)
  // A whole-database set carries marks too: at most one for each sale, and a few.
  const markPages = isWholeSet(tableRows) ? 1 + Math.ceil((tableRows.get('sales') ?? 0) / TABLE_PAGE_SIZE) : 0
  const serviceCalls = databaseCalls + 2 * pictures + presentBackupCalls(tableRows.size, presentRows) + markPages
  // Deleted and put back, by the larger of the two: the backup of what is here now must fit into one run as well, or nothing could bring it back.
  const writtenRows = 2 * ROWS_WRITTEN_PER_ROW * presentRows
  const fits = Math.max(rows, presentRows) <= RESTORE_RUN_MAX_ROWS && writtenRows <= allowedWrittenRows && databaseCalls <= allowedDatabaseCalls
    && pictures <= RESTORE_RUN_MAX_PICTURES && serviceCalls <= allowedServiceCalls
  return { tables: tableRows.size, rows, pictures, presentRows, databaseCalls, allowedDatabaseCalls, writtenRows, allowedWrittenRows, serviceCalls, allowedServiceCalls, fits }
}

/** The English of the language pack key with the same name as the code. */
export const RESTORE_TOO_LARGE_CODE = 'restore_too_large'
export const RESTORE_TOO_LARGE_TEXT = 'There is too much data to restore in one go. Nothing was changed. To go back in time, ask your provider: the database keeps its own history (Cloudflare: 30 days, Free plan 7 days).'

/** A restore refused before it touched anything; the page says it in the reader's language by its code. `detail` names the place, for the history. */
export class RestoreRefusedError extends Error {
  constructor(readonly code: string, text: string, options?: ErrorOptions & { detail?: string }) {
    super(options?.detail ? `${text} (${options.detail})` : text, options)
    this.name = 'RestoreRefusedError'
  }
}

export const RESTORE_NEWER_CODE = 'restore_newer_version'
export const RESTORE_NEWER_TEXT = 'This backup comes from a newer version of the system. Nothing was changed. Update the system first, then restore it.'
export const RESTORE_UNREADABLE_CODE = 'restore_unreadable'
export const RESTORE_UNREADABLE_TEXT = 'This backup file is incomplete or cannot be read. Nothing was changed. Choose another backup.'

export const RESTORE_NOT_FOUND_CODE = 'restore_not_found'
export const RESTORE_NOT_FOUND_TEXT = 'There is no backup with this name. Nothing was changed. Check the name.'
export const RESTORE_PARTS_MISSING_CODE = 'restore_parts_missing'
export const RESTORE_PARTS_MISSING_TEXT = 'This backup lacks tables that belong with the others. Nothing was changed. Choose a complete backup.'
export const RESTORE_MARKS_DIFFER_CODE = 'restore_marks_differ'
export const RESTORE_MARKS_DIFFER_TEXT = 'This backup does not hold all the settings it was made with. Nothing was changed. Choose another backup.'
export const RESTORE_ROWS_REFUSED_CODE = 'restore_rows_refused'
export const RESTORE_ROWS_REFUSED_TEXT = 'This backup holds rows that the system no longer accepts. Nothing was changed. Choose another backup.'

export const RESTORE_BACKUP_FAILED_CODE = 'restore_backup_failed'
export const RESTORE_BACKUP_FAILED_TEXT = 'A backup of the present data could not be made. No data was changed.'
export const RESTORE_DATA_CHANGED_CODE = 'restore_data_changed'
export const RESTORE_DATA_CHANGED_TEXT = 'Something was saved during the backup. No data was changed. Try again.'
export const RESTORE_IMPORT_OPEN_CODE = 'restore_import_open'
export const RESTORE_IMPORT_OPEN_TEXT = 'An import or a bulk delete is not finished. Nothing was changed. Finish or cancel it, then try again.'

const unreadableSet = (detail?: string, cause?: unknown) => new RestoreRefusedError(RESTORE_UNREADABLE_CODE, RESTORE_UNREADABLE_TEXT, { detail, cause })

/** Rows per table. */
export type TableRows = ReadonlyMap<string, number>

/** The rows each of these tables holds now: taken just before a backup is written, it is what that backup is compared with. */
export async function countTableRows(env: Env, tables: readonly string[]): Promise<Map<string, number>> {
  return new Map([...await captureRowidUpperBounds(env, tables, 'COUNT(*)')].map(([table, count]) => [table, count ?? 0]))
}

/** The app adds rows to these by itself, also while nobody works: more of them than counted says nothing about the shop. */
export const WRITTEN_BY_THE_APP: readonly string[] = ['settings', 'audit_logs', 'google_drive_sync_entries']

/**
 * Reads a backup that was just written back from the store, to its end, before what it holds is deleted. Throws when it is not whole, or when a table
 * has other than the rows counted just before: RESTORE_DATA_CHANGED_CODE when somebody saved in between. Otherwise it answers what a restore of it
 * would answer: null, or the reason for which it would be refused.
 */
export async function readBackBackup(env: Env, key: string, counted: TableRows): Promise<RestoreRefusedError | null> {
  const { reader, refusal } = await examineSet(env, key, await openBackupStream(env, key), { toTheEnd: true })
  if (refusal?.code === RESTORE_UNREADABLE_CODE) throw refusal
  for (const [table, rows] of counted) {
    const held = reader.tableRows.get(table)
    if (held === rows || (held !== undefined && held > rows && WRITTEN_BY_THE_APP.includes(table))) continue
    if ((await countTableRows(env, [table])).get(table) !== rows) throw new RestoreRefusedError(RESTORE_DATA_CHANGED_CODE, RESTORE_DATA_CHANGED_TEXT, { detail: table })
    throw new Error(`${table}: ${rows} rows counted, ${held ?? 'none'} in the backup`)
  }
  return refusal
}

/** Tables one comparison asks about: a D1 statement has a limited depth. */
const ROW_GUARD_TABLES = 20

/** For the transaction that deletes: it fails, and so deletes nothing, when a table no longer has the rows counted before its backup. */
export function sameRowsGuard(env: Env, counted: TableRows): D1PreparedStatement[] {
  const tables = [...counted].filter(([table]) => !WRITTEN_BY_THE_APP.includes(table)), guards: D1PreparedStatement[] = []
  for (let at = 0; at < tables.length; at += ROW_GUARD_TABLES) {
    const same = tables.slice(at, at + ROW_GUARD_TABLES).map(([table, rows]) => `(SELECT COUNT(*) FROM ${qid(table)}) = ${Math.trunc(rows)}`).join(' AND ')
    guards.push(env.DB.prepare(`SELECT CASE WHEN ${same} THEN 1 ELSE json('rows changed since the backup') END`))
  }
  return guards
}

/** After a delete that failed: whether a table has MORE rows than its backup holds, or fewer but not none. (None: an earlier part of the delete went through.) */
async function rowsChangedSince(env: Env, counted: TableRows): Promise<boolean> {
  const now = [...await countTableRows(env, [...counted.keys()].filter((table) => !WRITTEN_BY_THE_APP.includes(table)))]
  return now.some(([table, rows]) => rows !== counted.get(table)) && !now.some(([table, rows]) => rows === 0 && counted.get(table)! > 0)
}

type SavedData = { key: string; counted: TableRows }

// The backup a restore makes of what it is about to replace: the rows of the same tables, by the same function the resets use, and like theirs
// without pictures (a restore deletes none). When this returns, it has been read back and holds every row counted before.
async function savePresentData(env: Env, tables: readonly string[]): Promise<SavedData> {
  try {
    const counted = await countTableRows(env, tables)
    // Two sets made in one second share a name: never write over another one, least of all the one that is about to be restored.
    while (await env.ASSETS.head(`${CLOUDFLARE_BACKUP_PREFIX}business-os-cloudflare-${stamp()}.json`)) await new Promise((resolve) => setTimeout(resolve, 200))
    const { key } = await createSectionBackup(env, tables, 'manual')
    const refusal = await readBackBackup(env, key, counted).catch(async (error) => { await discardBackup(env, key); throw error })
    if (refusal) console.warn(`[backup] ${key} is whole, but a restore of it would be refused: ${refusal.message}`)
    return { key, counted }
  } catch (error) {
    if (error instanceof RestoreRefusedError && error.code === RESTORE_DATA_CHANGED_CODE) throw error
    throw new RestoreRefusedError(RESTORE_BACKUP_FAILED_CODE, RESTORE_BACKUP_FAILED_TEXT, { cause: error })
  }
}

/** What a set says about itself and what it really holds. */
type SetContents = { format: string; formatVersion: number; createdAt: string; source: string; summary: BackupPayload['summary'] | null; r2: BackupPayload['r2'] | null; columns: Map<string, string[]>; rows: number; marks?: unknown }

/** Why this set is not complete, or null. Complete means: the tables and rows it holds are the ones it was closed with. */
function incompleteSet(set: SetContents): RestoreRefusedError | null {
  if (set.format === 'business-os-cloudflare-backup' && set.formatVersion > 1) return new RestoreRefusedError(RESTORE_NEWER_CODE, RESTORE_NEWER_TEXT)
  return set.format !== 'business-os-cloudflare-backup' || set.formatVersion !== 1 || !set.columns.size
    || Number(set.summary?.tableCount) !== set.columns.size || Number(set.summary?.rowCount) !== set.rows ? unreadableSet() : null
}

/** `columns`: table -> column -> its default, as SQL. */
type LiveVersion = { columns: ReadonlyMap<string, ReadonlyMap<string, string | null>>; newest: string | null; highest: number | null }

/** The columns of every table a backup may hold, and which migrations this database has had. */
async function readLiveVersion(env: Env): Promise<LiveVersion> {
  const listed = await env.DB.prepare(`SELECT m.name AS table_name, c.name AS column_name, c.dflt_value AS preset FROM sqlite_master AS m JOIN pragma_table_info(m.name) AS c
    WHERE m.type = 'table' AND m.name IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...BACKUP_TABLES, 'd1_migrations'])).all<{ table_name: string; column_name: string; preset: string | null }>()
  countRawRows(listed)
  const columns = new Map<string, Map<string, string | null>>()
  for (const { table_name, column_name, preset } of listed.results || []) columns.set(table_name, (columns.get(table_name) ?? new Map()).set(column_name, preset))
  if (!columns.has('d1_migrations')) return { columns, newest: null, highest: null }
  const applied = await env.DB.prepare('SELECT name FROM d1_migrations ORDER BY id DESC').all<{ name: string }>()
  countRawRows(applied)
  const names = (applied.results || []).map((row) => row.name)
  return { columns, newest: names[0] ?? null, highest: names.reduce<number | null>((most, name) => Math.max(most ?? 0, migrationNumber(name) ?? 0), null) }
}

/**
 * A restore writes only the columns this database has, so a set from a newer version would lose what the newer ones hold. Migrations are not
 * applied in the order of their numbers (0343 came after 0345): a number above every one applied here, or a table or column unknown here, is newer.
 * No column a backup holds was ever removed (test-restore-across-migrations-pure.cjs), so an older set never looks newer. Tables that left the list
 * and those of the custom namespace are no restore targets and are passed over.
 */
function isNewerSet(columnsOfSet: ReadonlyMap<string, readonly string[]>, migration: string | null | undefined, live: LiveVersion): boolean {
  const number = migrationNumber(migration)
  return (number != null && live.highest != null && number > live.highest) || [...columnsOfSet].some(([table, columns]) => {
    const here = live.columns.get(table)
    return here ? columns.some((column) => !here.has(column)) : !table.startsWith('ct_') && !RETIRED_BACKUP_TABLES.has(table)
  })
}

export class RestoreTooLargeError extends RestoreRefusedError {
  constructor(readonly need: RestoreRunNeed) {
    super(RESTORE_TOO_LARGE_CODE, RESTORE_TOO_LARGE_TEXT)
    this.name = 'RestoreTooLargeError'
  }
}

// ------------------------------------------------- what the database would refuse
// A row can stand in the shop and still be refused when it is inserted again: the guards of an UPDATE and of an INSERT differ. A restore would then stop
// after it deleted everything. So the database's own guards are asked about the rows of the set before anything is touched.
/** `when`: the condition of each guard, word for word; it speaks of the new row as NEW. */
type InsertGuards = ReadonlyMap<string, { columns: string[]; guards: { name: string; when: string }[] }>
const GUARD_ROWS_PER_QUESTION = 1_000

/**
 * The guards that refuse an INSERT by looking at the new row alone and do not rest during a restore. Those that look at other tables too are answered by
 * SetReader (stock on what is switched off) or by the restore's own permit; test-restore-asks-every-guard-pure.cjs holds that there is no other.
 */
async function readInsertGuards(env: Env): Promise<InsertGuards> {
  const listed = await env.DB.prepare(`SELECT name, tbl_name AS table_name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE%'
    AND tbl_name IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(BACKUP_TABLES)).all<{ name: string; table_name: string; sql: string }>()
  countRawRows(listed)
  const found = new Map<string, { columns: string[]; guards: { name: string; when: string }[] }>()
  for (const { name, table_name: table, sql } of listed.results || []) {
    const when = /\bBEFORE\s+INSERT\s+ON\s+\S+\s+WHEN\b([\s\S]*)\bBEGIN\s+SELECT\s+RAISE\s*\(\s*ABORT\s*,\s*'[^']*'\s*\)\s*;\s*END\s*$/i.exec(sql.trim())?.[1]
    if (!when || /\b(FROM|JOIN)\b/i.test(when)) continue
    const entry = found.get(table) ?? { columns: [], guards: [] }
    entry.guards.push({ name, when })
    entry.columns = [...new Set([...entry.columns, ...[...when.matchAll(/\bNEW\s*\.\s*"?(\w+)"?/gi)].map((match) => match[1])])]
    found.set(table, entry)
  }
  return found
}

/** Which guard refuses rows of this table, and how many. A column the set does not have takes its default, as in the restore. */
async function askInsertGuards(env: Env, table: string, entry: { columns: string[]; guards: { name: string; when: string }[] }, held: readonly string[], rows: readonly unknown[][], live: LiveVersion): Promise<string | null> {
  const asked = entry.columns.filter((column) => held.includes(column))
  const columns = entry.columns.map((column) => `${held.includes(column) ? `json_extract(value, '$[${asked.indexOf(column)}]')` : `(${live.columns.get(table)?.get(column) ?? 'NULL'})`} AS ${qid(column)}`)
  const counts = entry.guards.map(({ when }, index) => `COALESCE(SUM(CASE WHEN (${when}) THEN 1 ELSE 0 END), 0) AS g${index}`)
  const answer = await env.DB.prepare(`SELECT ${counts.join(', ')} FROM (SELECT ${columns.join(', ')} FROM json_each(?)) AS NEW`).bind(JSON.stringify(rows)).all<Record<string, number>>()
  countRawRows(answer)
  const refusing = entry.guards.findIndex((_, index) => Number(answer.results?.[0]?.[`g${index}`] ?? 0) > 0)
  return refusing < 0 ? null : `${table}: ${answer.results![0][`g${refusing}`]} rows, ${entry.guards[refusing].name}`
}

// ------------------------------------------------- one reader for every question
/**
 * Reads a set once and remembers what a restore has to know about it. The first reason to refuse it counts. The dry run, the question before the hold,
 * the restore itself and the check of a backup just written all read through this, so they cannot answer differently
 * (test-restore-refusals-agree-pure.cjs).
 */
class SetReader {
  readonly contents: SetContents = { format: '', formatVersion: 0, createdAt: '', source: '', summary: null, r2: null, columns: new Map(), rows: 0 }
  /** Rows of the tables a restore puts back. */
  readonly tableRows = new Map<string, number>()
  readonly accountRows = new Map<string, { columns: string[]; rows: Record<string, unknown>[] }>()
  refusal: RestoreRefusedError | null = null
  /** Insert transactions each table takes, by the rule the inserts follow. */
  readonly batches = new Map<string, number>()
  private batch = { table: '', rows: 0, chars: 0 }
  /** Rows waiting to be shown to the guards of their table. */
  waiting: { table: string; rows: unknown[][] } | null = null
  private readonly offProducts = new Set<number>()
  private readonly lotsOfOffProducts = new Set<number>()
  private readonly offLots = new Set<number>()

  /** `unbounded`: the set is loaded by a tool outside a Worker run, so how much one run may do does not apply. No route asks for it. */
  constructor(private readonly env: Env, private readonly guards: InsertGuards, private readonly pictures: number | null, private readonly unbounded = false) {}

  refuse(refusal: RestoreRefusedError | null): void { this.refusal ??= refusal }

  see(event: BackupStreamEvent): void {
    const { contents } = this
    if (event.type === 'table') this.seeTable(event.table, event.columns)
    else if (event.type === 'row') { contents.rows += 1; this.seeRow(event.table, event.row) }
    else if (event.key === 'format') contents.format = String(event.value ?? '')
    else if (event.key === 'formatVersion') contents.formatVersion = Number(event.value)
    else if (event.key === 'createdAt') contents.createdAt = String(event.value || '')
    else if (/^marks\d*$/.test(event.key)) contents.marks = joinedMarks(contents.marks, event.value)
    else if (event.key === 'source') contents.source = String(event.value || '')
    else if (event.key === 'summary') contents.summary = event.value as BackupPayload['summary']
    else if (event.key === 'r2') contents.r2 = event.value as BackupPayload['r2']
  }

  private seeTable(table: string, columns: string[]): void {
    if (this.contents.columns.has(table)) this.refuse(unreadableSet('a table appears twice in it')) // each time costs calls of its own
    this.contents.columns.set(table, columns)
    if (table === 'custom_tables' && !columns.includes('name')) this.refuse(unreadableSet('Invalid custom table metadata: missing name column'))
    if (!(BACKUP_TABLES as readonly string[]).includes(table)) return
    this.tableRows.set(table, this.tableRows.get(table) ?? 0)
    if (RESTORE_ACCOUNT_TABLES.includes(table)) this.accountRows.set(table, { columns, rows: [] })
  }

  private seeRow(table: string, row: Record<string, unknown>): void {
    const count = this.tableRows.get(table)
    if (count === undefined) return
    this.tableRows.set(table, count + 1)
    if (this.refusal) return
    if (this.batch.table !== table || batchIsFull(this.batch.rows, this.batch.chars)) {
      this.batch = { table, rows: 0, chars: 0 }
      this.batches.set(table, (this.batches.get(table) ?? 0) + 1)
      const need = restoreRunNeed(this.env, this.tableRows, this.pictures ?? 0, this.batches, 0)
      if (!need.fits && !this.unbounded) return this.refuse(new RestoreTooLargeError(need))
    }
    this.batch.rows += 1
    this.batch.chars += rowChars(Object.values(row))
    this.accountRows.get(table)?.rows.push(row)
    // Custom metadata is backed up, but cannot authorize dropping an arbitrary system table during a later factory reset.
    if (table === 'custom_tables') try { assertCustomTableName(row?.name) } catch (error) { return this.refuse(unreadableSet((error as Error).message, error)) }
    this.refuseSwitchedOffStock(table, row)
    const guarded = this.guards.get(table)
    if (guarded) {
      if (this.waiting?.table !== table) this.waiting = { table, rows: [] }
      this.waiting.rows.push(guarded.columns.filter((column) => this.contents.columns.get(table)!.includes(column)).map((column) => row[column] ?? null))
    }
  }

  /** Stock on a product or a received date that is switched off: the guards of 0154 and 0242 no longer let it in. */
  private refuseSwitchedOffStock(table: string, row: Record<string, unknown>): void {
    const off = row.is_active !== undefined && Number(row.is_active) !== 1
    const refuse = () => this.refuse(new RestoreRefusedError(RESTORE_ROWS_REFUSED_CODE, RESTORE_ROWS_REFUSED_TEXT, { detail: `${table}: product_has_stock, on a product or a received date that is switched off` }))
    if (table === 'products' && off) {
      if (!Number.isSafeInteger(Number(row.id))) return this.refuse(unreadableSet('Invalid inactive product identity in backup'))
      this.offProducts.add(Number(row.id))
      if (Number(row.stock_quantity || 0) !== 0) refuse()
    } else if (table === 'product_batches') {
      if (this.offProducts.has(Number(row.variant_product_id))) this.lotsOfOffProducts.add(Number(row.id))
      if (off) this.offLots.add(Number(row.id))
    } else if ((table === 'branch_stock' && this.offProducts.has(Number(row.product_id)) && Number(row.quantity || 0) !== 0)
      || (table === 'branch_batch_stock' && this.lotsOfOffProducts.has(Number(row.batch_id)) && Number(row.quantity || 0) !== 0)
      || (table === 'branch_batch_stock' && this.offLots.has(Number(row.batch_id)) && Number(row.quantity || 0) > 0)
      || (table === 'damaged_stock_lots' && this.offProducts.has(Number(row.product_id)) && Number(row.quantity_remaining || 0) !== 0)) refuse()
  }
}

/** No foreign key says this order, but refuseSwitchedOffStock and the guards of 0154 and 0242 read these tables in it. */
const STOCK_TABLES_IN_ORDER = ['products', 'product_batches', 'branch_stock', 'branch_batch_stock', 'damaged_stock_lots']

type RestorePlan = {
  schema: RestoreSchema
  live: LiveVersion
  /** The number of the last migration the set had; null when it does not say. */
  setMigration: number | null
  /** What is put back, parents before children. */
  tables: string[]
  emptied: ReturnType<typeof tablesRestoreEmpties>
  later: ReturnType<typeof laterAddedHandling>
  need: RestoreRunNeed
}
type ExaminedSet = { reader: SetReader; lifecycle: BackupLifecycleState | null } & ({ refusal: RestoreRefusedError; plan: null } | { refusal: null; plan: RestorePlan })

/**
 * Everything that refuses a set, asked about its bytes and this database before anything is held or deleted. An older set is legitimate: its missing
 * columns take their defaults, and what later migrations did to the rows is done again after the inserts. `known`: a refusal the caller has already
 * found. `toTheEnd`: read on after a refusal, for a caller that describes the set or counts its rows.
 */
async function examineSet(env: Env, key: string, body: ReadableStream<Uint8Array>, options: { known?: RestoreRefusedError | null; toTheEnd?: boolean; unbounded?: boolean } = {}): Promise<ExaminedSet> {
  let reader: SetReader, lifecycle: BackupLifecycleState | null, live: LiveVersion
  const events = streamBackupEvents(body, options.unbounded) // only the load into an empty database reads the marks
  try {
    lifecycle = await getCloudflareBackupState(env, key.slice(CLOUDFLARE_BACKUP_PREFIX.length).replace(/\.json$/, ''))
    live = await readLiveVersion(env)
    const guards = await readInsertGuards(env)
    reader = new SetReader(env, guards, lifecycle?.copiedKeys.length ?? null, options.unbounded)
    reader.refuse(options.known ?? null)
    const showGuards = async () => {
      const { waiting } = reader
      reader.waiting = null
      if (!waiting?.rows.length || reader.refusal) return
      const refused = await askInsertGuards(env, waiting.table, guards.get(waiting.table)!, reader.contents.columns.get(waiting.table)!, waiting.rows, live)
      if (refused) reader.refuse(new RestoreRefusedError(RESTORE_ROWS_REFUSED_CODE, RESTORE_ROWS_REFUSED_TEXT, { detail: refused }))
    }
    while (options.toTheEnd || !reader.refusal) {
      let next: IteratorResult<BackupStreamEvent>
      try { next = await events.next() } catch (error) { reader.refuse(unreadableSet(undefined, error)); break }
      if (reader.waiting && (next.done || next.value.type !== 'row' || reader.waiting.rows.length >= GUARD_ROWS_PER_QUESTION)) await showGuards()
      if (next.done) break
      reader.see(next.value)
    }
  } finally {
    await events.return(undefined).catch(() => {})
    await body.cancel().catch(() => {})
  }
  if (!reader.refusal) reader.refuse(incompleteSet(reader.contents))
  if (!reader.refusal && isNewerSet(reader.contents.columns, reader.contents.summary?.schemaMigration, live)) reader.refuse(new RestoreRefusedError(RESTORE_NEWER_CODE, RESTORE_NEWER_TEXT))
  if (reader.refusal) return { reader, lifecycle, refusal: reader.refusal, plan: null }

  // Discovered once after the complete document has been read. Every decision about tables and their dependencies uses this one graph.
  const schema = await discoverRestoreSchema(env)
  const held = new Set(reader.contents.columns.keys()), setMigration = migrationNumber(reader.contents.summary?.schemaMigration)
  const missing = restoreDependencyError(schema, held, setMigration)
  if (missing) return { reader, lifecycle, refusal: new RestoreRefusedError(RESTORE_PARTS_MISSING_CODE, RESTORE_PARTS_MISSING_TEXT, { detail: missing }), plan: null }
  const tables = BACKUP_TABLES.filter((table) => held.has(table) && schema.tables.has(table))
  // The rows go in as they come: a child before its parent would stop the restore half-way.
  const place = new Map([...held].map((table, index) => [table, index]))
  const stockPlaces = STOCK_TABLES_IN_ORDER.flatMap((table) => place.get(table) ?? [])
  if (schema.references.some(({ table_name: child, parent_table: parent }) => parent !== null && (place.get(parent) ?? -1) > (place.get(child) ?? Infinity))
    || stockPlaces.some((at, index) => index > 0 && at < stockPlaces[index - 1])) {
    return { reader, lifecycle, refusal: unreadableSet('tables are not in dependency order'), plan: null }
  }
  const emptied = tablesRestoreEmpties(schema, held, setMigration)
  // What is here now is saved, read back and deleted in the same run.
  const present = [...(await countTableRows(env, [...new Set([...tables, ...emptied.all])])).values()].reduce((sum, count) => sum + count, 0)
  const need = restoreRunNeed(env, new Map(tables.map((table) => [table, reader.tableRows.get(table) ?? 0])),
    lifecycle?.copiedKeys.length ?? reader.contents.r2?.copiedKeys?.length ?? 0, reader.batches, present)
  if (!need.fits && !options.unbounded) return { reader, lifecycle, refusal: new RestoreTooLargeError(need), plan: null }
  return { reader, lifecycle, refusal: null, plan: { schema, live, setMigration, tables, emptied, later: laterAddedHandling(schema, held, emptied.all), need } }
}

/**
 * For lib/backupLoad.ts, before it writes anything: the rows per table, the ids the accounts name, and why the set would be
 * refused. It takes a whole-database set only; `lacking` names the backed-up tables of this database that such a set lacks.
 */
export async function examineSetForLoad(env: Env, key: string) {
  const { reader, refusal, plan } = await examineSet(env, key, await openBackupStream(env, key), { toTheEnd: true, unbounded: true })
  const held = reader.contents.columns, whole = isWholeSet(held)
  const lacking = whole ? BACKUP_TABLES.filter((table) => !held.has(table)) : []
  const live = lacking.length ? (await discoverRestoreSchema(env)).tables : new Set<string>()
  const named = (column: string) => [...new Set(reader.accountRows.get('users')?.rows.map((user) => user[column]).filter((id) => id != null))]
  // The summary's number against what the file really holds, before any filter. A part that could not be read is missing here.
  const counted = reader.contents.summary?.marks, found = Object.keys(reader.contents.marks ?? {}).length
  const lost = typeof counted === 'number' && counted !== found
    ? new RestoreRefusedError(RESTORE_MARKS_DIFFER_CODE, RESTORE_MARKS_DIFFER_TEXT, { detail: `${found} of ${counted}` }) : null
  return { createdAt: reader.contents.createdAt, marks: counted === null ? null : marksOfSet(reader.contents.marks), tables: Object.fromEntries(reader.tableRows), restored: plan?.tables ?? [], lacking: lacking.filter((table) => live.has(table)), organizations: named('organization_id'), organizationGroups: named('organization_group_id'),
    refusal: refusal ?? (whole ? lost : new RestoreRefusedError(RESTORE_PARTS_MISSING_CODE, RESTORE_PARTS_MISSING_TEXT, { detail: 'settings, users' })) }
}

export const RESET_TOO_LARGE_CODE = 'reset_too_large'
export const RESET_TOO_LARGE_TEXT = 'There is too much data here to reset in one go. Nothing was changed. Ask your provider for a new, empty database instead.'

// Whether the backup a reset takes first (of `tables`, or of everything) could be restored here: a reset nobody can undo must not start. A restore
// needs far more calls than writing that backup, so such a reset also finishes in its own run (test-reset-run-limit-pure.cjs). Changes nothing.
export async function resetCanBeRestored(env: Env, tables?: readonly string[]): Promise<boolean> {
  const wanted = tables ? [...restoreSafeSectionTables(tables)] : BACKUP_TABLES
  const existing = await presentTableNames(env, wanted)
  const counts = await captureRowidUpperBounds(env, wanted.filter((table) => existing.has(table)), 'COUNT(*)')
  const pictures = tables ? 0 : (await listAssets(env)).length
  return restoreRunNeed(env, new Map([...counts].map(([table, count]) => [table, count ?? 0])), pictures).fits
}

/** Cuts an ordered plan into consecutive runs of at most `perTransaction`; the runs concatenate back to the plan. */
export function splitRestoreDeletePlan<T>(plan: readonly T[], perTransaction: number = RESTORE_DELETE_STATEMENTS_PER_TRANSACTION): T[][] {
  if (!Number.isInteger(perTransaction) || perTransaction < 1) throw new Error('Restore transaction size must be a positive integer.')
  const parts: T[][] = []
  for (let start = 0; start < plan.length; start += perTransaction) parts.push(plan.slice(start, start + perTransaction))
  return parts
}

/**
 * Runs the restore's deletion plan and returns the statement count it submitted. A plan that fits one transaction (every
 * table today) is all-or-nothing, exactly as before: a failure changes no rows. A longer plan -- more BACKUP_TABLES than one
 * transaction holds -- runs as consecutive transactions IN THE SAME ORDER (children before parents, the products update after
 * the ledgers it reads), so the foreign-key order is unchanged and the restore never refuses merely because the schema grew.
 * Such a plan is not all-or-nothing, which the restore as a whole never was (the insert pass is many transactions, and
 * maintenance.ts holds the fence): a chunk that fails after an earlier one committed throws an error that says so, the route
 * records phase 'failed' and keeps maintenance on, and re-running the same backup (a full delete and reinsert) repairs it.
 */
export async function runRestoreDeletePlan(
  db: D1Database,
  plan: readonly D1PreparedStatement[],
  authorize: () => Promise<Parameters<typeof executeRawRestoreStockTransaction>[2]>,
  perTransaction: number = RESTORE_DELETE_STATEMENTS_PER_TRANSACTION,
): Promise<number> {
  const parts = splitRestoreDeletePlan(plan, perTransaction)
  let submitted = 0
  for (let index = 0; index < parts.length; index += 1) {
    try {
      await executeRawRestoreStockTransaction(db, parts[index], await authorize())
    } catch (error) {
      if (index === 0) throw error
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`Restore deletion stopped in part ${index + 1} of ${parts.length}; parts 1-${index} were already committed, so the database is partly cleared. `
        + `Maintenance stays on: re-run the restore from the same backup. (${reason})`, { cause: error })
    }
    submitted += stockTransactionStatementCount(parts[index].length)
  }
  return submitted
}

function restoreSafeSectionTables(tables: readonly string[]): Set<string> {
  const requested = new Set(tables)
  if ([...SALE_REPLAY_RESTORE_BUNDLE, ...SALE_REPLAY_OPTIONAL_TABLES].some((table) => requested.has(table))) {
    for (const table of [...SALE_REPLAY_RESTORE_BUNDLE, ...SALE_REPLAY_OPTIONAL_TABLES]) requested.add(table)
  }
  if (requested.has('products')) requested.add('product_cost_entries')
  return requested
}

// user_aliases and product_cost_entries joined the list long after they were created, so an older set can lack them while it
// restores the rows they belong to. Names are kept for the users still there; only costs typed after the set are dropped.
const KEPT_ALIASES_FLAG = 'restore_kept_user_aliases'
const COSTS_TYPED_AFTER_SET = "FROM product_cost_entries WHERE datetime(created_at) > COALESCE(datetime(?), '')"
const KEPT_ALIAS_OWNER = "u.id = json_extract(k.value, '$.user_id') AND u.username = json_extract(k.value, '$.username')"

function laterAddedHandling(schema: RestoreSchema, documentTables: ReadonlySet<string>, emptied: readonly string[]) {
  const lacks = (table: string) => schema.tables.has(table) && !documentTables.has(table) && !emptied.includes(table)
  return {
    keepAliases: documentTables.has('users') && lacks('user_aliases'),
    dropNewerCosts: documentTables.has('products') && lacks('product_cost_entries'),
  }
}

async function countCostsTypedAfter(env: Env, createdAt: string | null): Promise<RemovedRows[]> {
  const result = await env.DB.prepare(`SELECT COUNT(*) AS n ${COSTS_TYPED_AFTER_SET}`).bind(createdAt).all<{ n: number }>()
  countRawRows(result)
  return removedEntry('product_cost_entries', Number(result.results?.[0]?.n || 0))
}

type RestoreSchemaRow = { table_name: string; parent_table: string | null; fk_id: number | null; fk_seq: number | null }
type RestoreSchema = { tables: ReadonlySet<string>; references: readonly RestoreSchemaRow[] }
const MAX_RESTORE_SCHEMA_ROWS = 10000

// One statement captures all relevant live tables and every FK component from
// the same schema snapshot. LEFT JOIN retains tables with no foreign keys.
// The full allowlist (not just this document) is required for absent parents
// AND children. Internal D1/custom-data tables are not restore targets.
async function discoverRestoreSchema(env: Env): Promise<RestoreSchema> {
  const result = await env.DB.prepare(`
    SELECT m.name AS table_name, f."table" AS parent_table, f.id AS fk_id, f.seq AS fk_seq
    FROM sqlite_master AS m LEFT JOIN pragma_foreign_key_list(m.name) AS f ON 1 = 1
    WHERE m.type = 'table' AND m.name IN (SELECT value FROM json_each(?))
    ORDER BY m.name, f.id, f.seq
    LIMIT ${MAX_RESTORE_SCHEMA_ROWS + 1}
  `).bind(JSON.stringify([...BACKUP_TABLES, 'd1_migrations'])).all<RestoreSchemaRow>()
  countRawRows(result)
  const references = result.results || []
  if (references.length > MAX_RESTORE_SCHEMA_ROWS) throw new Error('Restore schema exceeds the safe discovery limit; no database rows have been changed.')
  return { tables: new Set(references.map(row => row.table_name)), references }
}

/** The app's sign of a whole-database set. */
const isWholeSet = (tables: { has(table: string): boolean }): boolean => tables.has('settings') && tables.has('users')

/**
 * Live tables a set could not hold because they did not exist when it was made (`newer`), and the ones of them its restore
 * empties. A whole-database set empties them all; a smaller one only those whose rows hang on what it restores.
 */
function tablesNewerThanSet(schema: RestoreSchema, documentTables: ReadonlySet<string>, setMigration: number | null) {
  const newer = new Set<string>(setMigration == null ? [] : BACKUP_TABLES.filter((table) =>
    schema.tables.has(table) && !documentTables.has(table) && BACKUP_TABLE_BORN[table] > setMigration))
  if (isWholeSet(documentTables)) return { newer, emptied: newer }
  const restoresBundle = SALE_REPLAY_RESTORE_BUNDLE.some((table) => documentTables.has(table))
  const emptied = new Set([...newer].filter((table) => restoresBundle && (SALE_REPLAY_RESTORE_BUNDLE as readonly string[]).includes(table)))
  let size = -1
  while (size !== emptied.size) {
    size = emptied.size
    for (const { table_name: table, parent_table: parent } of schema.references) {
      if (parent && newer.has(table) && (documentTables.has(parent) || emptied.has(parent))) emptied.add(table)
    }
  }
  return { newer, emptied }
}

/**
 * Everything a restore of this set empties without refilling. `optional`: a sales set from before the payment ledger still
 * clears the live ledger, or its rows would sit against sales the restore rolls back.
 */
function tablesRestoreEmpties(schema: RestoreSchema, documentTables: ReadonlySet<string>, setMigration: number | null) {
  const optional: string[] = SALE_REPLAY_OPTIONAL_TABLES.filter((t) => schema.tables.has(t) && !documentTables.has(t)
    && SALE_REPLAY_RESTORE_BUNDLE.some((table) => documentTables.has(table)))
  // user_aliases is never emptied outright: it falls with `users` and is put back (laterAddedHandling).
  const newer = [...tablesNewerThanSet(schema, documentTables, setMigration).emptied].filter((t) => !optional.includes(t) && t !== 'user_aliases')
  return { optional, newer, all: [...optional, ...newer] }
}

function restoreDependencyError(schema: RestoreSchema, documentTables: ReadonlySet<string>, setMigration: number | null = null): string | null {
  const liveTables = new Set<string>(BACKUP_TABLES.filter(table => schema.tables.has(table)))
  const { newer, emptied } = tablesNewerThanSet(schema, documentTables, setMigration)
  const restored = new Set([...liveTables].filter(table => documentTables.has(table) || emptied.has(table)))
  if (restored.has('users') && liveTables.has('user_aliases')) restored.add('user_aliases')
  if (restored.size === liveTables.size) return null
  const missing = new Set<string>()
  if ([...SALE_REPLAY_RESTORE_BUNDLE, ...SALE_REPLAY_OPTIONAL_TABLES].some(table => restored.has(table))) {
    // An optional member the document lacks is cleared by the restore itself, so it is not a missing dependency.
    for (const table of SALE_REPLAY_RESTORE_BUNDLE) {
      if (liveTables.has(table) && !restored.has(table)) missing.add(table)
    }
  }
  // Check both ends of declared dependencies among backed-up tables. Missing
  // children can BLOCK or CASCADE a parent DELETE; missing parents can make
  // later INSERTs fail. Never clear an absent table to work around either.
  // Table presence, not current row counts, determines safety: an empty table
  // can gain rows between validation and restore. Unrelated scoped backups
  // (e.g. settings alone) still work.
  for (const reference of schema.references) {
    const table = reference.table_name, parent = reference.parent_table
    if (!liveTables.has(table) || !parent || !liveTables.has(parent) || restored.has(table) === restored.has(parent)) continue
    // A newer parent can stay: the restored rows were written before it existed and cannot point at it.
    if (restored.has(table) && newer.has(parent)) continue
    missing.add(restored.has(table) ? parent : table)
  }
  return missing.size ? `missing dependency tables: ${[...missing].sort().join(', ')}` : null
}

export type RemovedRows = { table: string; label: string; rows: number }

const TABLE_WORDS: Record<string, string> = {
  sale_payment_events: 'payment records',
  inventory_check_approvals: 'count approvals',
  inventory_check_lot_lines: 'counted received dates',
  fee_types: 'expense types',
  fee_labels: 'expense labels',
  product_cost_entries: 'typed cost prices',
  portal_accounts: 'website accounts',
  portal_member_events: 'website account changes',
  user_aliases: 'old cashier names',
}

function removedEntry(table: string, rows: number): RemovedRows[] {
  return rows > 0 ? [{ table, label: TABLE_WORDS[table] ?? table.replace(/_/g, ' '), rows }] : []
}

async function countRemovedRows(env: Env, tables: readonly string[]): Promise<RemovedRows[]> {
  if (!tables.length) return []
  const results = await env.DB.batch<{ n: number }>(tables.map((table) => env.DB.prepare(`SELECT COUNT(*) AS n FROM ${qid(table)}`)))
  countRawRows(results)
  return tables.flatMap((table, index) => removedEntry(table, Number(results[index].results?.[0]?.n || 0)))
}

function removedRowsReport(removed: RemovedRows[], done: boolean) {
  if (!removed.length) return {}
  const list = removed.map((entry) => `${entry.rows} ${entry.label}`).join(', ')
  return { removedRows: removed, removedRowsMessage: `Not in this backup, so ${done ? 'the restore removed' : 'restoring it removes'}: ${list}.` }
}

// ------------------------------------------------- restored asset bytes
// S-uploads2a fix 4 (2026-09-27). The restore writes a backup's asset copies
// back under uploads/, the public prefix /uploads/* serves on the admin
// origin, so it is one more writer of uploads/ and goes through the gate
// every upload goes through (uploadSecurity.ts classifyUploadedBuffer; since
// S-uploads3 also the stored-media detection the purge keeps by, below).
// Before, it copied back whatever bytes a backup held under whatever type
// they had been stored with: a PDF, a web page or a polyglot image from a
// backup taken before the allowlist came straight back into uploads/, and
// a stored text/html was replayed. Owner rules: storage holds only images
// and videos, and nothing may be lost. Now, for each copied key:
//   - an image or video the upload gate accepts is written back with the
//     type detected from its bytes, never the stored one;
//   - anything else is NEVER written under uploads/. Its bytes are copied
//     unchanged, stored metadata included, to quarantine/<time>/<its key>
//     (the owner-run purge's layout; /uploads/* cannot reach quarantine/)
//     and listed in the report's withheldAssets with the reason and where
//     the bytes are. If that copy fails they stay in the backup's folder,
//     and the entry says so. A live file under that key is left alone.
//   - the document names the folder and the keys, and a Drive restore
//     stages the document from outside: only a backup asset folder
//     (backups/cloudflare/<name>/assets/) is read, and only uploads/ keys
//     are written.
// S-uploads3 (2026-09-27): parity with the owner-run purge. The gate for NEW
// uploads refuses HEIC, BMP, camera raw, MP4 brands off its list (Canon
// `CAEP`, `mp21`) and audio, but a stored one is somebody's photo or clip:
// the purge keeps it, /uploads/* serves the photos and videos among it, and
// a restore used to withhold it as not-media. Now whatever the purge keeps as
// other media (uploadSecurity.ts detectOtherMedia -- the purge's own code,
// held token-identical by scripts/test-upload-classifier-parity-pure.cjs) is
// written back under uploads/ with a plain media type for its format
// (otherMediaContentType; octet-stream when there is none), never the stored
// one. Text that merely starts like media (otherMediaLooksLikeText), which
// the purge lists for review, is withheld as not-media. New uploads stay as
// strict as before: this is only the restore's judgement of stored bytes.
// A copy up to RESTORE_ASSET_SCAN_MAX_BYTES is read and checked whole, as an
// upload is (the embedded-markup scan needs every byte; Library uploads are
// at most 25 MB). A larger one is judged by its first bytes and streamed,
// re-read pinned to the etag that was judged, so the bytes written are the
// bytes checked and never all held in memory. Only a video is written back
// that way, and another media format (judged by its first bytes, as the
// purge judges a large file): no Library image is that large, and one that
// is cannot be checked in memory, so it is withheld.
export const RESTORE_ASSET_SCAN_MAX_BYTES = 32 * 1024 * 1024
const RESTORE_ASSET_HEAD_BYTES = 64 * 1024
const RESTORE_QUARANTINE_ROOT = 'quarantine/'

export type WithheldAssetReason =
  | 'not-media' // not an image or video the Library stores
  | 'image-with-code' // an image carrying web-page or script code
  | 'empty'
  | 'too-large-to-check' // an image over RESTORE_ASSET_SCAN_MAX_BYTES
  | 'outside-uploads' // the backup lists a key outside uploads/; not read
  | 'outside-backup-folder' // the backup names a folder that is not a backup asset folder; not read

// keptAt: where the bytes are now -- the quarantine copy, the backup's own
// copy when the quarantine copy failed, or null when nothing was read.
export type WithheldAsset = { key: string; reason: WithheldAssetReason; keptAt: string | null }

type AssetRestoreOutcome =
  | { kind: 'restored' }
  | { kind: 'missing' }
  | { kind: 'withheld'; reason: WithheldAssetReason; keptAt: string }

function isBackupAssetsFolder(prefix: string): boolean {
  return prefix.startsWith(CLOUDFLARE_BACKUP_PREFIX) && /^[^/]+\/assets\/$/.test(prefix.slice(CLOUDFLARE_BACKUP_PREFIX.length))
}

function isUploadsKey(key: unknown): key is string {
  return typeof key === 'string' && key.startsWith('uploads/') && key.length > 'uploads/'.length
}

// Reads the first `size` bytes of a body into one buffer and cancels the rest.
async function readAssetBytes(body: ReadableStream<Uint8Array>, size: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(size)
  const reader = body.getReader()
  let offset = 0
  let ended = false
  try {
    while (offset < size) {
      const next = await reader.read()
      if (next.done) { ended = true; break }
      const take = Math.min(next.value.byteLength, size - offset)
      bytes.set(next.value.subarray(0, take), offset)
      offset += take
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => {})
  }
  if (offset !== size) throw new Error('Backed-up asset ended early.')
  return bytes
}

// `whole` false: `bytes` are only the start of a copy too large to check;
// `size` is the copy's full size. S-uploads5 (R-S-uploads4 F10): what the
// copy is comes from judgeStoredMedia -- the purge's and /uploads/*'s own
// judgement, made on the same first bytes -- so a restore writes back
// exactly what the purge keeps and /uploads/* serves. An image is still
// scanned whole for markup.
export function judgeRestoredAsset(bytes: Uint8Array, whole: boolean, size: number = bytes.length): { contentType: string } | { reason: WithheldAssetReason } {
  if (whole && bytes.length === 0) return { reason: 'empty' }
  const stored = judgeStoredMedia(bytes, size, whole)
  if (stored && stored.kind === 'allowed') {
    const format = stored.format
    if (format.kind === 'video') return { contentType: format.mime }
    if (!whole) return { reason: 'too-large-to-check' }
    return containsEmbeddedMarkup(bytes) ? { reason: 'image-with-code' } : { contentType: format.mime }
  }
  if (stored && stored.kind === 'other') return { contentType: otherMediaContentType(stored.media) }
  return { reason: 'not-media' }
}

async function restoreBackedUpAsset(env: Env, backedUpKey: string, originalKey: string, quarantinePrefix: string): Promise<AssetRestoreOutcome> {
  const object = await env.ASSETS.get(backedUpKey)
  if (!object || !object.body) return { kind: 'missing' }
  const whole = object.size <= RESTORE_ASSET_SCAN_MAX_BYTES
  const bytes = await readAssetBytes(object.body, whole ? object.size : RESTORE_ASSET_HEAD_BYTES)
  const verdict = judgeRestoredAsset(bytes, whole, object.size)
  // What is written: the bytes checked, or the same object streamed again
  // (null when it changed or went away since).
  const content = async (): Promise<Uint8Array | ReadableStream | null> => {
    if (whole) return bytes
    const again = await env.ASSETS.get(backedUpKey, { onlyIf: { etagMatches: object.etag } })
    return again && 'body' in again && again.body ? again.body : null
  }
  if ('contentType' in verdict) {
    const data = await content()
    if (!data) return { kind: 'missing' }
    await env.ASSETS.put(originalKey, data, { httpMetadata: { contentType: verdict.contentType } })
    return { kind: 'restored' }
  }
  const quarantineKey = `${quarantinePrefix}${originalKey}`
  try {
    const data = await content()
    if (!data) return { kind: 'withheld', reason: verdict.reason, keptAt: backedUpKey }
    await env.ASSETS.put(quarantineKey, data, { httpMetadata: object.httpMetadata, customMetadata: object.customMetadata })
    return { kind: 'withheld', reason: verdict.reason, keptAt: quarantineKey }
  } catch (_) {
    return { kind: 'withheld', reason: verdict.reason, keptAt: backedUpKey }
  }
}

/** `unbounded`: see SetReader. Only lib/backupLoad.ts, which runs in a local Worker on a runner, passes it. */
export async function restoreCloudflareBackup(env: Env, source: string, onProgress?: (progress: RestoreProgress) => Promise<void>, restoreToken?: string, presentData: PresentData = 'leave', unbounded = false) {
  const key = resolveBackupKey(source)

  // Streaming restore (10.1). The old path called object.json() -- the ENTIRE
  // backup parsed into one object -- then built an INSERT for every row before
  // applying any, so a database large enough to have OOMed its own backup
  // OOMed restoring it. Now the document is read as a byte stream and applied
  // one bounded batch at a time; peak memory is a single row plus a small carry
  // buffer, never the whole backup.
  //
  // Two passes, because foreign keys demand all DELETEs (children first) before
  // any INSERT (parents first), and streaming discovers tables one at a time:
  //   Pass 1 -- read the whole set and ask everything that could refuse it.
  //   Pass 2 -- stream rows and INSERT them in batches; capture the small
  //             r2/summary metadata (which follows the tables) for asset restore.

  // The caller asked the same before it took its hold (planCloudflareRestore); this asks about the bytes that are really about to be restored.
  const validatedSource = await openPinnedBackupSource(env, key)
  const { reader, lifecycle, refusal, plan } = await examineSet(env, key, validatedSource.body, { unbounded })
  if (refusal) throw refusal
  const { contents, accountRows } = reader
  const { live, setMigration: backupMigrationNumber, tables: orderedTables, emptied, later } = plan
  const documentTables = new Set(contents.columns.keys())
  const setCreatedAt = contents.createdAt || null
  const backupMigration = contents.summary?.schemaMigration ?? null
  const liveMigration = live.newest
  const schemaMismatch = backupMigration && liveMigration && backupMigration !== liveMigration
    ? { backup: backupMigration, live: liveMigration }
    : null

  // Honesty over silence (Part-77): a table this deployment backs up that
  // the DOCUMENT doesn't carry (an older backup, from before that table
  // joined BACKUP_TABLES) is neither cleared nor restored -- its live rows
  // survive against otherwise-rolled-back data. That can leave e.g. the lot
  // ledger describing stock the restored branch_stock no longer has. Unsafe
  // dependency gaps were refused above; report any unrelated omitted tables
  // rather than letting a scoped restore read as complete.
  const tablesNotInBackup = (BACKUP_TABLES as readonly string[]).filter((t) => !documentTables.has(t) && !emptied.all.includes(t)
    && !(later.keepAliases && t === 'user_aliases') && !(later.dropNewerCosts && t === 'product_cost_entries'))

  await restoreStockAuthority(env, restoreToken || '', source)

  // Every refusal has been asked, and the hold keeps every other write out: this is the last state of the shop before the restore.
  let saved: SavedData | null = null
  if (presentData !== 'leave') {
    await onProgress?.({ phase: 'saving' })
    // Everything the delete plan below takes away, also what falls with it (old cashier names) or in part (cost prices typed since). Held by
    // scripts/test-restore-empties-what-it-saved-pure.cjs.
    const replaced = [...orderedTables, ...emptied.all, ...(later.keepAliases ? ['user_aliases'] : []), ...(later.dropNewerCosts ? ['product_cost_entries'] : [])]
    try { saved = await savePresentData(env, replaced) } catch (error) {
      const goOn = presentData === 'save-if-possible' && error instanceof RestoreRefusedError && error.code === RESTORE_BACKUP_FAILED_CODE
      if (!goOn) throw error
      console.error('[backup] the present data could not be backed up; restoring without it, as confirmed', (error.cause as Error)?.message || error)
    }
  }

  // Acquire and verify the second response BEFORE any destructive callback or
  // DELETE. A later overwrite cannot substitute bytes into this held response.
  // Future retirement/admission belongs here, after pinning and inside cleanup.
  const restoreSource = await openPinnedBackupSource(env, key, validatedSource.identity)
  try {
    let statementCount = 0
    // A write that was let in before the hold may still have landed after the backup: then nothing is deleted.
    const deletes: D1PreparedStatement[] = saved ? sameRowsGuard(env, saved.counted) : []
    // Not a backup table, so the schema discovery above does not list it: ask for it directly (older databases lack it).
    const hasCrossingLog = orderedTables.includes('inventory_movements')
      && (await presentTableNames(env, [STOCK_CROSSING_ALERTS_TABLE])).has(STOCK_CROSSING_ALERTS_TABLE)
    const removed = await countRemovedRows(env, emptied.all)
    if (later.dropNewerCosts) {
      removed.push(...await countCostsTypedAfter(env, setCreatedAt))
      deletes.push(env.DB.prepare(`DELETE ${COSTS_TYPED_AFTER_SET}`).bind(setCreatedAt))
    }
    if (later.keepAliases) {
      // In the delete's own transaction: a restore stopped after it and run again still has the names. The outer SELECT
      // writes nothing once they are gone, so the second run does not overwrite what the first one saved.
      deletes.push(env.DB.prepare(`INSERT INTO system_flags (key, value, updated_at)
        SELECT '${KEPT_ALIASES_FLAG}', names, CURRENT_TIMESTAMP FROM (
          SELECT json_group_array(json_object('id', a.id, 'user_id', a.user_id, 'username', u.username, 'alias', a.alias, 'created_at', a.created_at)) AS names,
            COUNT(*) AS n FROM user_aliases AS a JOIN users AS u ON u.id = a.user_id
        ) WHERE n > 0
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`))
    } else if (orderedTables.includes('users')) {
      // This set brings its own names: what a stopped restore of an older one had kept must not come back with a later one.
      deletes.push(env.DB.prepare(`DELETE FROM system_flags WHERE key = '${KEPT_ALIASES_FLAG}'`))
    }
    for (const table of emptied.optional) deletes.push(env.DB.prepare(`DELETE FROM ${qid(table)}`))
    // 0272: the crossing log is not backed up, but its claim keys embed movement and sale ids that this restore rolls back;
    // leaving its rows would let an old key swallow the first crossing after the restore. Cleared whenever the movements are.
    if (hasCrossingLog) deletes.push(env.DB.prepare(`DELETE FROM ${qid(STOCK_CROSSING_ALERTS_TABLE)}`))
    const deleteOrder = BACKUP_TABLES.filter((t) => orderedTables.includes(t) || emptied.newer.includes(t))
    for (const table of [...deleteOrder].reverse()) {
      if (table === 'products') {
        // This is the existing snapshot-replacement path: child ledgers have
        // been cleared in this same transaction. Recompute their derived cache
        // before replacing product identities; every stock trigger stays on.
        deletes.push(env.DB.prepare(`UPDATE products SET stock_quantity=0
          WHERE NOT EXISTS(SELECT 1 FROM branch_stock WHERE product_id=products.id AND quantity<>0)
            AND NOT EXISTS(SELECT 1 FROM product_batches b JOIN branch_batch_stock s ON s.batch_id=b.id
              WHERE b.variant_product_id=products.id AND s.quantity<>0)
            AND NOT EXISTS(SELECT 1 FROM damaged_stock_lots WHERE product_id=products.id AND quantity_remaining<>0)`))
      }
      deletes.push(env.DB.prepare(`DELETE FROM ${qid(table)}`))
    }
    // The accounts come back in the transaction that deletes them: if this run stops later, somebody can still sign in and run it again.
    for (const [table, { columns, rows }] of accountRows) {
      if (orderedTables.includes(table) && columns.length) deletes.push(...insertStatements(env, table, columns, rows.map((row) => columns.map((column) => row[column] ?? null))))
    }
    // From here on the hold names the backup made first: if this run stops, that is the way back.
    await onProgress?.({ phase: 'deleting', ...(saved ? { presentBackup: saved.key } : {}) })
    try {
      statementCount += await runRestoreDeletePlan(env.DB, deletes, () => restoreStockAuthority(env, restoreToken || '', source))
    } catch (error) {
      // The comparison stands in the first transaction, so when it was the reason, nothing has been deleted.
      if (saved && await rowsChangedSince(env, saved.counted)) throw new RestoreRefusedError(RESTORE_DATA_CHANGED_CODE, RESTORE_DATA_CHANGED_TEXT, { cause: error })
      throw error
    }

    // Pass 2: stream rows and insert in bounded batches, per table.
    let insertColumns: string[] = []
    let batch: unknown[][] = []
    let batchChars = 0
    let restoreTable = ''
    // A row of these may point at a later row of its own table (a closed branch at its successor): the check waits for the end of the transaction.
    const pointsAtItself = new Set(plan.schema.references.filter((reference) => reference.parent_table === reference.table_name).map((reference) => reference.table_name))

    // Progress throttle: report every 10th flush rather than each one -- the
    // maintenance-state write behind onProgress is one extra D1 statement.
    // A slow database reports by time instead (RESTORE_BEAT_MS): a hold that is silent reads as stopped.
    let tableRowsDone = 0
    let flushesSinceProgress = 0
    let lastSignMs = Date.now()

    const flush = async () => {
      if (!batch.length) return
      const statements = insertStatements(env, restoreTable, insertColumns, batch)
      if (pointsAtItself.has(restoreTable)) statements.unshift(env.DB.prepare('PRAGMA defer_foreign_keys = ON'))
      await executeRawRestoreStockTransaction(env.DB, statements, await restoreStockAuthority(env, restoreToken || '', source))
      statementCount += stockTransactionStatementCount(statements.length)
      tableRowsDone += batch.length
      batch = []
      batchChars = 0
      flushesSinceProgress += 1
      if (flushesSinceProgress >= RESTORE_BATCHES_PER_PROGRESS || Date.now() - lastSignMs >= RESTORE_BEAT_MS) {
        flushesSinceProgress = 0
        lastSignMs = Date.now()
        await onProgress?.({ phase: 'inserting', table: restoreTable || undefined, rowsDone: tableRowsDone })
      }
    }

    for await (const ev of streamBackupEvents(restoreSource.body)) {
      if (ev.type === 'table') {
        await flush()
        if (orderedTables.includes(ev.table)) {
          tableRowsDone = 0
          flushesSinceProgress = 0
          lastSignMs = Date.now()
          await onProgress?.({ phase: 'inserting', table: ev.table, rowsDone: 0 })
        }
        insertColumns = ev.columns // every one is known here: isNewerSet
        restoreTable = orderedTables.includes(ev.table) && !accountRows.has(ev.table) && insertColumns.length ? ev.table : ''
      } else if (ev.type === 'row' && restoreTable) {
        const values = insertColumns.map((column) => ev.row[column] ?? null)
        batch.push(values)
        batchChars += rowChars(values)
        if (batchIsFull(batch.length, batchChars)) await flush()
      }
    }
    await flush()
    if (later.keepAliases) {
      const gone = await env.DB.prepare(`SELECT COUNT(*) AS n FROM system_flags AS s, json_each(s.value) AS k
        WHERE s.key = '${KEPT_ALIASES_FLAG}' AND NOT EXISTS (SELECT 1 FROM users AS u WHERE ${KEPT_ALIAS_OWNER})`).all<{ n: number }>()
      countRawRows(gone)
      removed.push(...removedEntry('user_aliases', Number(gone.results?.[0]?.n || 0)))
      await executeRawRestoreStockTransaction(env.DB, [
        env.DB.prepare(`INSERT OR IGNORE INTO user_aliases (id, user_id, alias, created_at)
          SELECT json_extract(k.value, '$.id'), u.id, json_extract(k.value, '$.alias'), json_extract(k.value, '$.created_at')
          FROM system_flags AS s, json_each(s.value) AS k JOIN users AS u ON ${KEPT_ALIAS_OWNER}
          WHERE s.key = '${KEPT_ALIASES_FLAG}'`),
        env.DB.prepare(`DELETE FROM system_flags WHERE key = '${KEPT_ALIASES_FLAG}'`),
      ], await restoreStockAuthority(env, restoreToken || '', source))
    }
    // A backup older than migration 0270 (or one with no schema stamp) holds the implicit-only permission shapes.
    const permissionRowsMaterialized = orderedTables.includes('roles') && orderedTables.includes('users')
      && (backupMigrationNumber == null || backupMigrationNumber < PERMISSION_EXTRAS_MIGRATION)
      ? await materializeRestoredPermissionExtras(env, restoreToken || '', source)
      : 0
    if (orderedTables.includes('users') && (backupMigrationNumber == null || backupMigrationNumber < ACCOUNT_ORGANIZATION_MIGRATION)) {
      await assignRestoredAccountsOrganization(env, restoreToken || '', source)
    }
    // Loaded on demand: a set with the same last migration and every column of today has nothing to catch up on.
    const older = backupMigration !== liveMigration || [...contents.columns].some(([table, columns]) => columns.length < (live.columns.get(table)?.size ?? 0))
    const repeatedMigrations = older ? await (await import('./restoredRowChanges')).repeatRowChanges(contents.columns, backupMigrationNumber, live.columns,
      async (statements) => { await executeRawRestoreStockTransaction(env.DB, statements.map((sql) => env.DB.prepare(sql)), await restoreStockAuthority(env, restoreToken || '', source)) }) : []
    await onProgress?.({ phase: 'assets' })
    lastSignMs = Date.now()

    // Restore whichever asset bytes this backup actually copied (best-effort;
    // see createCloudflareBackup's MAX_ASSET_BYTES_PER_BACKUP cap). A backup
    // taken before the asset-copy work, or one whose catalog exceeded the cap,
    // may have copiedKeys missing/incomplete; restoredAssets/missingAssets makes
    // that visible instead of silently claiming every image came back. Each
    // copy passes the upload gate first; what does not is withheld (see
    // RESTORE_ASSET_SCAN_MAX_BYTES above).
    const r2Meta = contents.r2
    const copiedKeys = lifecycle?.copiedKeys || r2Meta?.copiedKeys || []
    const assetsPrefix = lifecycle?.assetsPrefix || r2Meta?.assetsPrefix
    // Pool layout: the bytes live in the shared pool under the name of (key + etag) from the asset list; an older backup
    // keeps its own assets/ folder and is read exactly as before.
    const pooled = (lifecycle?.assetLayout || r2Meta?.assetLayout) === ASSET_LAYOUT_POOL
    const assetEntries = new Map<string, AssetEntry>((lifecycle?.assets || r2Meta?.assets || []).map((asset) => [asset.key, asset]))
    let restoredAssets = 0
    const missingAssets: string[] = []
    const withheldAssets: WithheldAsset[] = []
    if (assetsPrefix) {
      const folderIsBackup = pooled ? assetsPrefix === BACKUP_ASSET_POOL_PREFIX : isBackupAssetsFolder(assetsPrefix)
      const quarantinePrefix = `${RESTORE_QUARANTINE_ROOT}${new Date().toISOString().replace(/[:.]/g, '-')}/`
      for (const originalKey of copiedKeys) {
        if (Date.now() - lastSignMs >= RESTORE_BEAT_MS) {
          lastSignMs = Date.now()
          await onProgress?.({ phase: 'assets', rowsDone: restoredAssets })
        }
        if (!folderIsBackup || !isUploadsKey(originalKey)) {
          withheldAssets.push({ key: String(originalKey), reason: folderIsBackup ? 'outside-uploads' : 'outside-backup-folder', keptAt: null })
          continue
        }
        try {
          const entry = assetEntries.get(originalKey)
          const backedUpKey = pooled
            ? (entry ? assetPoolKey(entry) : null)
            : `${assetsPrefix}${originalKey.replace(/^uploads\//, '')}`
          if (!backedUpKey) { missingAssets.push(originalKey); continue }
          const outcome = await restoreBackedUpAsset(env, backedUpKey, originalKey, quarantinePrefix)
          if (outcome.kind === 'restored') restoredAssets += 1
          else if (outcome.kind === 'missing') missingAssets.push(originalKey)
          else withheldAssets.push({ key: originalKey, reason: outcome.reason, keptAt: outcome.keptAt })
        } catch (_) {
          missingAssets.push(originalKey)
        }
      }
    }

    return {
      key,
      restoredAt: new Date().toISOString(),
      summary: contents.summary,
      tables: orderedTables.length,
      statements: statementCount,
      restoredAssets,
      assetsNotRestored: (lifecycle?.assets?.length || r2Meta?.assets?.length || 0) - restoredAssets,
      missingAssets: missingAssets.length ? missingAssets : undefined,
      // New (S-uploads2a): copies not written back under uploads/.
      withheldAssets: withheldAssets.length ? withheldAssets : undefined,
      schemaMigration: backupMigration,
      permissionRowsMaterialized: permissionRowsMaterialized || undefined,
      repeatedMigrations: repeatedMigrations.length ? repeatedMigrations : undefined,
      // The backup made of the data this restore replaced; null when there was none to make or it was confirmed to go on without.
      presentBackup: saved?.key ?? null,
      schemaMismatch: schemaMismatch || undefined,
      tablesNotInBackup: tablesNotInBackup.length ? tablesNotInBackup : undefined,
      ...removedRowsReport(removed, true),
    }
  } finally {
    // Includes callback/SQL/parser failures; never mask the original failure.
    // The route retains maintenance on failure. No source objects are deleted.
    await restoreSource.body.cancel().catch(() => {})
  }
}

// The last bytes of a backup are its summary. An uncompressed one (the Free plan writes those) gives it up without the document being read.
const BACKUP_SUMMARY_TAIL_BYTES = 4096

async function readBackupSummaryTail(env: Env, key: string): Promise<BackupPayload['summary'] | null> {
  const object = await env.ASSETS.get(key, { range: { suffix: BACKUP_SUMMARY_TAIL_BYTES } })
  if (!object || !('body' in object) || !object.body) return null
  const text = (await object.text()).slice(-BACKUP_SUMMARY_TAIL_BYTES)
  try { return JSON.parse(/"summary":(\{[^{}]*\})\}\s*$/.exec(text)?.[1] ?? 'null') } catch { return null }
}

/** The clear case, from the last bytes alone: more rows than one run can restore. */
async function tooLargeByItsSummary(env: Env, key: string): Promise<RestoreTooLargeError | null> {
  const summary = await readBackupSummaryTail(env, key)
  if (!summary || !Number.isSafeInteger(summary.tableCount) || !Number.isSafeInteger(summary.rowCount)) return null
  // As if every row were in one table, and none here now: the least these rows can take.
  const tables = Math.min(Math.max(summary.tableCount, 0), BACKUP_TABLES.length)
  const least = restoreRunNeed(env, new Map(Array.from({ length: tables }, (_, index) => [`table ${index}`, index ? 0 : Math.max(summary.rowCount, 0)])), 0, undefined, 0)
  return least.fits ? null : new RestoreTooLargeError(least)
}

/** Asked BEFORE anything is held or deleted: throws the reason for which this set would be refused (RestoreRefusedError). */
export async function planCloudflareRestore(env: Env, source: string): Promise<RestoreRunNeed> {
  const key = resolveBackupKey(source)
  const refusal = await tooLargeByItsSummary(env, key)
  if (refusal) throw refusal
  const examined = await examineSet(env, key, await openBackupStream(env, key))
  if (examined.refusal) throw examined.refusal
  return examined.plan.need
}

/** The tables of a set that can be read to its end and whose own counts add up; otherwise null. */
async function tablesOfWholeSet(env: Env, key: string): Promise<Set<string> | null> {
  try {
    const body = await openBackupStream(env, key)
    try { return new Set((await inspectCloudflareBackupStream(body)).tableNames) } finally { await body.cancel().catch(() => {}) }
  } catch { return null }
}

// Whether this set may finish a restore that stopped: the same set again, or one that holds every table the stopped one had begun to replace (the
// set saved before it does). A smaller one would release the hold while the other tables are still empty. If the stopped set cannot be read any
// more, every table of the live database is asked for.
export async function finishesStoppedRestore(env: Env, source: string, stoppedSource: string): Promise<boolean> {
  const key = resolveBackupKey(source), stoppedKey = resolveBackupKey(stoppedSource)
  if (key === stoppedKey) return true
  const held = await tablesOfWholeSet(env, key)
  if (!held) return false
  const live = await presentTableNames(env, BACKUP_TABLES)
  const replaced = await tablesOfWholeSet(env, stoppedKey)
  return [...live].every((table) => held.has(table) || (replaced !== null && !replaced.has(table)))
}

/** What this restore would remove without putting anything in its place. */
async function rowsRestoreRemoves(env: Env, reader: SetReader, { emptied, later }: RestorePlan): Promise<RemovedRows[]> {
  const removed = await countRemovedRows(env, emptied.all)
  if (later.dropNewerCosts) removed.push(...await countCostsTypedAfter(env, reader.contents.createdAt || null))
  if (later.keepAliases) {
    const setUsers = new Map(reader.accountRows.get('users')?.rows.map((user) => [user.id, user.username]))
    const named = await env.DB.prepare('SELECT u.id, u.username FROM user_aliases AS a JOIN users AS u ON u.id = a.user_id').all<{ id: number; username: string }>()
    countRawRows(named)
    removed.push(...removedEntry('user_aliases', (named.results || []).filter((user) => setUsers.get(user.id) !== user.username).length))
  }
  return removed
}

/** The dry run: describes the set and says what a restore would answer. A file that cannot be read has nothing to describe: that refusal is thrown. */
export async function validateCloudflareBackup(env: Env, source: string) {
  const key = resolveBackupKey(source)
  const { reader, lifecycle, refusal, plan } = await examineSet(env, key, await openBackupStream(env, key), { known: await tooLargeByItsSummary(env, key), toTheEnd: true })
  if (refusal?.code === RESTORE_UNREADABLE_CODE) throw refusal
  const { contents } = reader
  const removed = plan ? await rowsRestoreRemoves(env, reader, plan) : []
  const copiedCount = lifecycle?.copiedKeys.length ?? contents.r2?.copiedKeys?.length ?? contents.summary?.assetsBackedUp ?? 0
  const assetCount = lifecycle?.assets.length ?? contents.r2?.assets?.length ?? contents.summary?.assetCount ?? 0
  return {
    key,
    createdAt: contents.createdAt,
    source: contents.source,
    summary: contents.summary,
    tables: contents.columns.size,
    // Surfaces the asset-completeness gap described on summary.assetsSkipped
    // at validate/dry-run time too, not just after a real restore.
    assetsBackedUp: copiedCount,
    assetCount,
    status: lifecycle?.status || 'finalized',
    failedAssets: lifecycle?.failedKeys.length || 0,
    // Pictures that are missing or still being copied (status, failedAssets) do not stop a restore: it puts back what is there.
    restorable: !refusal,
    restoreErrorCode: refusal?.code,
    restoreError: refusal?.message,
    ...removedRowsReport(removed, false),
  }
}

export type StreamedBackupInspection = {
  createdAt: string
  source: string
  runtime: string
  summary: BackupPayload['summary']
  r2: BackupPayload['r2'] | null
  tableCount: number
  rowCount: number
  tableNames: string[]
}

/**
 * Validates a complete backup document without materializing its tables.
 * Exported for the Google Drive staging path, which tees the remote response:
 * one branch streams into R2 while this branch proves the format, version,
 * JSON structure and summary counts. Any corruption rejects the stage.
 */
export async function inspectCloudflareBackupStream(body: ReadableStream<Uint8Array>): Promise<StreamedBackupInspection> {
  let format = ''
  let formatVersion = 0
  let createdAt = ''
  let source = ''
  let runtime = ''
  let summary: BackupPayload['summary'] | null = null
  let r2: BackupPayload['r2'] | null = null
  let tableCount = 0
  let rowCount = 0
  const tableNames: string[] = []
  for await (const event of streamBackupEvents(body)) {
    if (event.type === 'table' && event.table === 'custom_tables' && !event.columns.includes('name')) {
      throw new Error('Invalid custom table metadata: missing name column.')
    }
    if (event.type === 'row' && event.table === 'custom_tables') assertCustomTableName(event.row?.name)
    if (event.type === 'table') { tableCount += 1; tableNames.push(event.table) }
    else if (event.type === 'row') rowCount += 1
    else if (event.key === 'format') format = String(event.value || '')
    else if (event.key === 'formatVersion') formatVersion = Number(event.value || 0)
    else if (event.key === 'createdAt') createdAt = String(event.value || '')
    else if (event.key === 'source') source = String(event.value || '')
    else if (event.key === 'runtime') runtime = String(event.value || '')
    else if (event.key === 'summary') summary = event.value as BackupPayload['summary']
    else if (event.key === 'r2') r2 = event.value as BackupPayload['r2']
  }
  if (format !== 'business-os-cloudflare-backup' || formatVersion !== 1 || !summary || !r2) {
    throw new Error('Unsupported backup format')
  }
  if (!createdAt || Number.isNaN(Date.parse(createdAt))) throw new Error('Backup has an invalid creation timestamp')
  if (source !== 'manual' && source !== 'scheduled') throw new Error('Backup has an invalid source')
  if (runtime !== 'cloudflare-workers') throw new Error('Backup has an invalid runtime')
  if (Number(summary.tableCount) !== tableCount || Number(summary.rowCount) !== rowCount) {
    throw new Error('Backup summary counts do not match its streamed table data')
  }
  return { createdAt, source, runtime, summary, r2, tableCount, rowCount, tableNames }
}

export async function storeSystemJob(env: Env, job: Record<string, unknown>) {
  const id = String(job.id || crypto.randomUUID())
  // Generated identity/freshness fields must win over a caller spreading a
  // previously stored job. Otherwise lifecycle progress updates retain their
  // original timestamp and appear stuck in the UI/system-job sort order.
  const item = { ...job, id, updated_at: new Date().toISOString() }
  await env.CACHE.put(`system-job:${id}`, JSON.stringify(item), { expirationTtl: 7 * 24 * 60 * 60 })
  return item
}

export async function getSystemJob(env: Env, id: string) {
  const raw = await env.CACHE.get(`system-job:${id}`)
  return raw ? JSON.parse(raw) as Record<string, unknown> : null
}

// Legacy backend/src/routes/system/index.ts exposes GET /system/jobs backed
// by a `system_jobs` SQL table (ORDER BY created_at DESC LIMIT). Cloudflare
// stores jobs in KV instead (see storeSystemJob above), which has no ORDER
// BY, so we page through the prefix and sort client-side.
export async function listSystemJobs(env: Env, limit = 25) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25))
  const items: Record<string, unknown>[] = []
  let cursor: string | undefined
  do {
    const page = await env.CACHE.list({ prefix: 'system-job:', cursor, limit: 1000 })
    for (const key of page.keys) {
      const raw = await env.CACHE.get(key.name)
      if (!raw) continue
      try {
        items.push(JSON.parse(raw))
      } catch {
        // skip malformed entries rather than fail the whole list
      }
    }
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)

  items.sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')))
  return items.slice(0, safeLimit)
}
