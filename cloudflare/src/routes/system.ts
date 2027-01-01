import { executeStockTransaction } from '../lib/stockTransaction'
import { Hono } from 'hono'
import type { Env } from '../index'
import { closeLiveConnections, getSessionUser, requireAuth } from '../lib/auth'
import { RESET_UNUSED_DELIVERY_CONTACTS_SQL } from '../lib/contactDeleteGuard'
import { hasPermission, isAdminControlUser } from '../lib/permissions'
import { getDb } from '../lib/db'
import { audit, auditRefusalOnce } from '../lib/audit'
import { parseIntegrityCursor, runDataIntegrityCheck, runIntegrityPart } from '../lib/dataIntegrity'
import { productStockGuardError } from '../lib/productStockGuard'
import { listObjects, deleteObject, deleteObjectsBulk } from '../lib/r2'
import { variantKeysForUploadKeys } from '../lib/imageVariantStore'
import { cleanOrphanImportStaging } from '../lib/importRetention'
import { sanitizeMediaList } from '../lib/media'
import { ensureCoreDataInvariants, dropAllCustomTables, FACTORY_RESET_TABLES, FULL_RESET_EXTRA_TABLES, PRODUCTS_RESET_TABLES, RESET_LOCKED_SALE_TABLES, RESET_LOCKED_TABLES, SALES_RESET_TABLES, presentResetTables, resolveSeedAdminPassword } from '../lib/coreDataInvariants'
import { BACKUP_TABLES, createBackupForReset, createSectionBackup, discardBackup, readBackBackup, RESTORE_DATA_CHANGED_CODE, RestoreRefusedError, WRITTEN_BY_THE_APP, type TableRows } from '../lib/backup'
import { uploadAssetNames, uploadNamesShown, uploadTextsInUse } from '../lib/uploadReferences'
import { broadcast } from '../durable-objects/broadcastHub'
import { bumpVersion, bumpVersions, getVersionsWithFallback, isUnsafeVersion } from '../lib/cache'
import { reportError } from '../lib/errorReporting'
import { checkRateLimit, clientNetworkKey, getClientIp, peekRateLimit } from '../lib/rateLimit'
import { actorSnapshot } from '../lib/actorSnapshot'
import { denyUnlessAdministrator, denyUnlessCurrentPassword, denyUnlessRepairPermission } from '../lib/destructiveStepUp'
import { getPlanLimits, resolvePlanTier } from '../lib/planTier'
import { resetCanBeRestored, RESET_TOO_LARGE_CODE, RESET_TOO_LARGE_TEXT } from '../lib/backup'
import { removeProposals } from '../lib/productProposals'

// Each R2 delete is its own subrequest, and a Worker invocation has a
// hard ceiling on how many it may make. A catalog of ~6,700 products with
// up to three images each is ~20,000 objects, so firing them all off at
// once (which is what a single Promise.all over the whole list did) blows
// that ceiling and takes the whole request down AFTER the database delete
// has already committed -- the worst possible place to fail.
//
// So the deletes are capped and, crucially, REPORTED: whatever is left
// over is stated in the response rather than being silently treated as
// deleted. Those objects are no longer referenced by any product row, so
// they surface in the Library and can be removed there.
//
// A4 (session 05): 200 -> 500 under the Feb-2026 Paid limits (10,000
// subrequests/invocation, pinned in wrangler.toml -- 500 is 5% of it).
// The deletes below run SEQUENTIALLY, so the honest per-run bound is the
// admin's wall-clock wait: ~20-40ms per delete keeps 500 inside ~10-20s
// on top of an already-heavy reset. Deliberately NOT raised to "the whole
// catalog": a 20k-object sweep belongs to a continuation design, not one
// interactive request, and the leftover-reporting path already handles
// the remainder honestly.
//
// The number itself now lives in lib/planTier.ts (maxImageDeletesPerReset)
// because it is plan-sensitive: Free allows 50 external subrequests per
// invocation, so 500 is not a cap there, it is a guaranteed mid-loop
// failure. It is read per request at the call site below rather than kept
// as a second copy here that could drift from the table.

const SALE_RECORD_RESET_GUARD_KEY = 'sale_record_events_reset_guard'
const SALE_INCIDENT_RECOVERY_RESET_GUARD_KEY = 'sale_incident_recovery_reset_guard'
const SALE_NOT_PAID_STOCK_RECOVERY_RESET_GUARD_KEY = 'sale_not_paid_stock_recovery_reset_guard'

type ResetStatement = { sql: string; params?: Record<string, unknown> }

/** Asked before a reset does anything, its own backup included: what it deletes must be able to come back from that backup. */
async function denyUnlessResetFits(c: any, tables?: readonly string[]) {
  if (await resetCanBeRestored(c.env, tables)) return null
  return c.json({ success: false, code: RESET_TOO_LARGE_CODE, error: RESET_TOO_LARGE_TEXT }, 409)
}

// CACHE-LIFECYCLE R2: a reset changes what every cache entry, ETag and open page describes, so the database gets a new data epoch. It runs once
// the wipe has committed and before the pages are told: a device that refreshes on the broadcast already sees the new epoch and drops what it
// holds. The wipe cannot be undone by a failed rotation, so a failure is reported and the route still answers what it did.
async function rotateEpochAfterReset(env: Env, source: string): Promise<void> {
  try {
    const { rotateDataEpoch } = await import('../lib/dataEpoch')
    await rotateDataEpoch(env)
  } catch (error) {
    // The wipe has committed: nothing after it may turn the answer into a failure, reporting included.
    try { await reportError(env.SENTRY_DSN, error, { source: 'worker', location: `${source}: data epoch rotation` }) } catch { /* reporting never fails a reset */ }
  }
}

/** A reset that deleted nothing asks the person to try again, so its attempt does not count (countResetAttempt). */
function refuseReset(c: any, code: string, error: string, more: Record<string, unknown> = {}) {
  c.set('attempt', null)
  return c.json({ success: false, code, error, ...more }, 409)
}

async function resetFailed(c: any, error: unknown, fallback: string) {
  const message = (error as Error).message || fallback
  if (message.includes('reset_outcome_unknown')) return c.json({ success: false, code: 'reset_outcome_unknown', error: 'The database did not answer. Check whether the data is still there before trying again.' }, 503)
  if (message.includes('reset_shop_changed')) return refuseReset(c, 'reset_shop_changed', 'Something was saved during the backup. Nothing was deleted. Try again when nobody uses the shop.')
  if (message.includes('reset_shift_open')) return refuseReset(c, 'reset_shift_open', 'A shift is still open. Close it first. Nothing was deleted.')
  if (!message.includes('reset_actor_changed')) return c.json({ success: false, error: message }, 500)
  return c.json({ success: false, code: 'reset_actor_changed', error: 'Your account or its rights changed, so the reset stopped.' }, 409)
}

// sale_record_events is immutable outside restore/reset. Keep its short-lived
// reset authority inside the same D1 transaction as every destructive delete:
// no request can observe the flag and a failure rolls the flag and deletes back.
function guardSaleRecordReset(statements: ResetStatement[], actor: any, seen: ResetStatement[], token: string): ResetStatement[] {
  return [
    // The backup before this can take minutes: stop if the account or its rights changed since the request was let in, or if anything the backup may
    // not hold was saved.
    { sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM users u LEFT JOIN roles r ON r.id=u.role_id
      WHERE u.id=@actorId AND u.is_active=1 AND u.deleted_at IS NULL
      AND u.permissions IS @own AND r.code IS @roleCode AND r.permissions IS @rolePermissions) THEN 1
      ELSE json_extract('[1]','$[reset_actor_changed]') END`,
      params: { actorId: Number(actor.id), own: actor.permissions ?? null, roleCode: actor.role_code ?? null, rolePermissions: actor.role_permissions ?? null } },
    ...seen,
    {
      sql: `INSERT INTO system_flags(key,value,updated_at)
            VALUES(@key,json_object('mode','reset','token',@token),CURRENT_TIMESTAMP)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`,
      params: { key: SALE_RECORD_RESET_GUARD_KEY, token },
    },
    {
      sql: `INSERT INTO system_flags(key,value,updated_at)
            VALUES(@key,json_object('mode','reset','token',@token),CURRENT_TIMESTAMP)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`,
      params: { key: SALE_INCIDENT_RECOVERY_RESET_GUARD_KEY, token },
    },
    {
      sql: `INSERT INTO system_flags(key,value,updated_at)
            VALUES(@key,json_object('mode','reset','token',@token),CURRENT_TIMESTAMP)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`,
      params: { key: SALE_NOT_PAID_STOCK_RECOVERY_RESET_GUARD_KEY, token },
    },
    ...statements,
    {
      sql: `DELETE FROM system_flags
            WHERE key=@key AND json_extract(value,'$.mode')='reset'
              AND json_extract(value,'$.token')=@token`,
      params: { key: SALE_NOT_PAID_STOCK_RECOVERY_RESET_GUARD_KEY, token },
    },
    {
      sql: `DELETE FROM system_flags
            WHERE key=@key AND json_extract(value,'$.mode')='reset'
              AND json_extract(value,'$.token')=@token`,
      params: { key: SALE_INCIDENT_RECOVERY_RESET_GUARD_KEY, token },
    },
    {
      sql: `DELETE FROM system_flags
            WHERE key=@key AND json_extract(value,'$.mode')='reset'
              AND json_extract(value,'$.token')=@token`,
      params: { key: SALE_RECORD_RESET_GUARD_KEY, token },
    },
  ]
}

const app = new Hono<{ Bindings: Env; Variables: { user: any } }>()

// The website and the sign-in page have nobody signed in: a few reports per
// network, and one ceiling a day for all of them together, because anybody on
// the internet can call this and the error service takes 5,000 a month.
const SIGNED_OUT_REPORTS_A_DAY = 50
async function admitSignedOutReport(env: Env, ip: string) {
  // Read first: when the day is used up, one more stranger writes nothing.
  const day = await peekRateLimit(env, 'client_error_signed_out_day', 'all', SIGNED_OUT_REPORTS_A_DAY, 24 * 60 * 60_000)
  if (!day.allowed) return day
  const own = await checkRateLimit(env, 'client_error_signed_out', clientNetworkKey(ip), 5, 10 * 60_000)
  return own.allowed ? checkRateLimit(env, 'client_error_signed_out_day', 'all', SIGNED_OUT_REPORTS_A_DAY, 24 * 60 * 60_000) : own
}

// Browser-side crash reporting. The frontend does NOT hold the Sentry DSN
// and does not talk to Sentry directly: the DSN stays out of the browser
// bundle, and PII scrubbing happens in exactly one place (lib/errorReporting)
// rather than being implemented twice and drifting apart.
//
// Ahead of requireAuth, the only route of this file that is: the public
// website crashes on visitors' phones too. Rate-limited, because a crash loop
// in one browser tab could otherwise burn the whole Sentry allowance.
app.post('/client-error', async (c) => {
  if (!c.env.SENTRY_DSN) return c.json({ success: true, reported: false, reason: 'off' })
  const user = await getSessionUser(c).catch(() => null)
  const limit = await (user
    ? checkRateLimit(c.env, 'client_error', String(user.id), 20, 60_000)
    : admitSignedOutReport(c.env, getClientIp(c.req.raw))).catch(() => ({ allowed: false }))
  // Deliberately 200, not 429: this endpoint reports a crash that ALREADY
  // happened. Handing the browser an error here would mean the error
  // handler itself now has an error to handle.
  if (!limit.allowed) return c.json({ success: true, reported: false, reason: 'rate_limited' })

  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const message = String(body?.message || '').slice(0, 1000)
  if (!message) return c.json({ success: true, reported: false, reason: 'empty' })

  const error = new Error(message)
  if (body?.stack) error.stack = String(body.stack).slice(0, 4000)
  const reported = await reportError(c.env.SENTRY_DSN, error, {
    source: 'browser',
    // A page id, never a URL -- a URL carries the query string, which is
    // where search terms and membership lookups live.
    location: /^[A-Za-z][\w-]{0,59}$/.test(String(body?.page || '')) ? String(body.page) : null,
    release: /^[0-9a-f]{7,40}$/.test(String(body?.release || '')) ? String(body.release) : null,
    role: user ? user.role_code || null : 'visitor',
  })
  return c.json({ success: true, reported })
})

app.use('*', requireAuth)

// Every route behind this helper DESTROYS data (reset-data, reset-section,
// finalize-migration, factory-reset, forced orphan cleanup), so it demands
// 'backup_restore' (restore/reset, sensitivity: critical) -- NOT 'backup',
// which is the EXPORT permission that is deliberately safe to hand to more
// people (see lib/permissions.ts's backup/backup_restore note and
// routes/backups.ts's restore branch, which draws the same line). Gating
// these on 'backup' let an export-only account wipe the database -- and
// factory-reset hands back the reseeded admin password, so that account
// also got full takeover (Part-77 CRITICAL, auth audit).
async function denyUnlessRestorePermission(c: any) {
  const user = c.get('user')
  if (!hasPermission(user, 'backup_restore')) {
    await auditRefusalOnce(c.env, Number(user?.id) || null, actorSnapshot(user), c.req.path, 'restore_permission_required')
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  return null
}

// The typed phrase and the acknowledged warning, enforced here so no reset relies
// on its dialog. reset-data and reset-section share the wording and the codes.
function denyUnlessResetConfirmed(c: any, body: { confirm?: unknown; acknowledged?: unknown }, phrase: string) {
  if (body.confirm !== phrase) return c.json({ success: false, error: `Type ${phrase} to confirm. No data was changed.`, code: 'reset_confirm_required' }, 400)
  if (body.acknowledged !== true) return c.json({ success: false, error: 'Acknowledge the reset warning before confirming. No data was changed.', code: 'reset_acknowledgement_required' }, 400)
  return null
}

/** Of these `uploads/...` keys the ones that the texts show. */
function shownUploadKeys(texts: readonly string[], keys: readonly string[]): Set<string> {
  return new Set([...uploadNamesShown(texts, keys.map((key) => key.replace(/^uploads\//, '')))].map((name) => `uploads/${name}`))
}

function resetDeleteStatements(tables: readonly string[]): ResetStatement[] {
  // Counts, shifts, payments and changes of a sale may only be added to, except during a restore. For their deletes alone the reset says it is one, inside
  // this transaction, so nobody else sees it; a real restore under way makes the INSERT fail and the reset with it.
  const locked = RESET_LOCKED_TABLES.filter((table) => tables.includes(table))
  return [
    ...(locked.length ? [
      { sql: "INSERT INTO system_flags(key,value,updated_at) VALUES('maintenance',json_object('mode','restore','by','reset'),CURRENT_TIMESTAMP)" },
      ...locked.map((table) => ({ sql: `DELETE FROM "${table}"` })),
      { sql: "DELETE FROM system_flags WHERE key='maintenance' AND json_extract(value,'$.by')='reset'" },
    ] : []),
    ...tables.filter((table) => !locked.includes(table)).flatMap((table) => table === 'products'
      ? [{ sql: 'UPDATE products SET stock_quantity = 0' }, { sql: `DELETE FROM "${table}"` }]
      : [{ sql: `DELETE FROM "${table}"` }]),
  ]
}

/** What the shop held before the backup: `still` stops a delete when it is no longer so, `counted` is what the backup must hold, `figures` is what the history says. */
type SeenShop = { still: ResetStatement[]; counted: TableRows; figures: Record<string, number> }

/**
 * What the tables hold before the backup begins, as statements that stop the reset when it is no longer so: a sale made meanwhile would be deleted and be in
 * no backup. Compared for each table: how many rows, the newest, and the sum of the times of change and of the quantities.
 * Refuses before a backup is made (each one pushes an older one out) when a shift is open that would stay without its sales: its drawer would be counted
 * wrong.
 */
async function seenBeforeBackup(c: any, db: ReturnType<typeof getDb>, tables: readonly string[]): Promise<SeenShop | Response> {
  const kept = tables.filter((table) => (BACKUP_TABLES as readonly string[]).includes(table) && !WRITTEN_BY_THE_APP.includes(table))
  const found = await db.prepare(`SELECT m.name AS name, EXISTS(SELECT 1 FROM pragma_table_info(m.name) WHERE name = 'updated_at') AS dated,
      EXISTS(SELECT 1 FROM pragma_table_info(m.name) WHERE name = 'quantity') AS counted
    FROM sqlite_master m WHERE m.type = 'table' AND m.name IN (SELECT value FROM json_each(@names)) ORDER BY m.name`).all<{ name: string; dated: number; counted: number }>({ names: JSON.stringify(kept) })
  const one = (table: { name: string; dated: number; counted: number }) => `(SELECT COUNT(*) || '/' || COALESCE(MAX(rowid), 0)${
    table.dated ? " || '/' || COALESCE(SUM(unixepoch(updated_at)), 0)" : ''}${table.counted ? " || '/' || COALESCE(SUM(quantity), 0)" : ''} FROM "${table.name}")`
  const groups: string[] = []
  for (let at = 0; at < found.length; at += 25) groups.push(`json_array(${found.slice(at, at + 25).map(one).join(',')})`) // D1 allows a function 32 arguments
  const shifts: ResetStatement[] = !tables.includes('sales') || tables.includes('shift_sessions') ? [] : [{
    sql: `SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM shift_sessions WHERE closed_at IS NULL AND cancelled_at IS NULL) THEN 1 ELSE json_extract('[1]','$[reset_shift_open]') END`,
  }]
  const figured = RESET_FIGURES.filter((table) => table !== 'delivery_contacts' && found.some(({ name }) => name === table))
  let answers: Array<{ results?: Array<Record<string, unknown>> }>
  try {
    answers = await db.batch([...groups.map((group) => ({ sql: `SELECT ${group} AS seen` })), ...shifts, ...(figured.length ? [{ sql: resetFiguresSql(figured) }] : [])]) as typeof answers
  } catch (error) {
    return resetFailed(c, error, 'Reset failed')
  }
  const texts = groups.map((_, nth) => String(answers[nth]?.results?.[0]?.seen ?? '[]'))
  const facts = texts.flatMap((text) => JSON.parse(text) as string[])
  return {
    still: [...shifts, ...groups.map((group, nth) => ({
      sql: `SELECT CASE WHEN ${group} = @seen THEN 1 ELSE json_extract('[1]','$[reset_shop_changed]') END`,
      params: { seen: texts[nth] },
    }))],
    counted: new Map(found.map(({ name }, nth) => [name, Number(facts[nth]?.split('/')[0])])),
    figures: (figured.length ? answers[answers.length - 1]?.results?.[0] || {} : {}) as Record<string, number>,
  }
}

/** What the window of a reset says in figures before, and its line in the history after. */
const RESET_FIGURES = ['sales', 'returns', 'products', 'customers', 'suppliers', 'delivery_contacts', 'fees'] as const
/** As the pages count: a removed product keeps its row, and the general customer is nobody's. Of the drivers, those that no sale and no expense names. */
const resetFiguresSql = (tables: readonly string[]) => `SELECT ${tables.map((table) => `(${
  table === 'delivery_contacts' ? RESET_UNUSED_DELIVERY_CONTACTS_SQL.replace(/^\s*DELETE/, 'SELECT COUNT(*)') : `SELECT COUNT(*) FROM ${table}${
    table === 'products' ? ' WHERE is_active = 1' : table === 'customers' ? ' WHERE COALESCE(is_anonymous, 0) = 0' : ''}`
}) AS ${table}`).join(', ')}`

app.get('/reset-figures', async (c) => {
  const denied = await denyUnlessRestorePermission(c)
  if (denied) return denied
  const figures = await getDb(c.env).prepare(resetFiguresSql(RESET_FIGURES)).get<Record<string, number>>()
  return c.json({ success: true, figures })
})

/** The tables this reset clears, in figures. Of the drivers all that are gone: those an expense still names stay (lib/contactDeleteGuard.ts). */
const figuresGone = ({ counted, figures }: SeenShop, keptDrivers = 0): Record<string, number> => Object.fromEntries(RESET_FIGURES.filter((table) => counted.has(table))
  .map((table): [string, number] => [table, table === 'delivery_contacts' ? Number(counted.get(table)) - keptDrivers : Number(figures[table])]).filter(([, rows]) => rows > 0))

const RESET_DONE_KEY = 'reset_done'

/** Deletes in one transaction, or nothing at all. */
async function runReset(db: ReturnType<typeof getDb>, statements: ResetStatement[], actor: any, seen: ResetStatement[]): Promise<void> {
  const token = crypto.randomUUID()
  const mark = {
    sql: 'INSERT INTO system_flags(key,value,updated_at) VALUES(@key,@token,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP',
    params: { key: RESET_DONE_KEY, token },
  }
  try {
    await executeStockTransaction(db, guardSaleRecordReset([...statements, mark], actor, seen, token), 'retry')
  } catch (error) {
    // The answer can be lost after everything is deleted; sent again, the batch finds an empty shop and stops. Its mark says that it is done.
    let done: { value: string } | undefined
    for (let left = 3; ; left -= 1) {
      try {
        done = await db.prepare('SELECT value FROM system_flags WHERE key = @key').get<{ value: string }>({ key: RESET_DONE_KEY })
        break
      } catch {
        if (left <= 1) throw new Error('reset_outcome_unknown')
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    }
    if (done?.value !== token) throw error
  }
  try { await db.prepare('DELETE FROM system_flags WHERE key = @key').run({ key: RESET_DONE_KEY }) } catch { /* the next reset writes over it */ }
}

// This one-time identity repair is driven only from the signed-in Admin UI.
// The session cookie is SameSite=Lax, but an explicit exact-origin check keeps
// the unsafe request boundary self-contained if cookie or browser behaviour
// changes later. Browser fetches always send Origin for POST; rejecting a
// missing value also prevents a copied command from bypassing the reviewed UI
// preview/confirmation flow.
function denyCrossOriginMaintenanceRequest(c: any, requireOrigin: boolean) {
  const origin = c.req.header('Origin')
  let requestOrigin = ''
  try { requestOrigin = new URL(c.req.url).origin } catch { /* denied below */ }
  if ((requireOrigin && !origin) || (origin && origin !== requestOrigin) || c.req.header('Sec-Fetch-Site') === 'cross-site') {
    return c.json({ success: false, error: 'This maintenance action must be submitted from the same origin.' }, 403)
  }
  return null
}

// Simple fixed-window rate limit backed by the CACHE KV namespace. Mirrors
// the intent of backend's applyRouteRateLimit (5 resets / 10 min) -- not a
// byte-for-byte port, KV doesn't give us that, but it stops the same
// accidental-double-click / scripted-retry problem.
async function rateLimited(c: any, name: string, max: number, windowSeconds: number, countWhenAnswered = false): Promise<boolean> {
  const user = c.get('user')
  const key = `ratelimit:${name}:${user?.id ?? 'anon'}`
  const raw = await c.env.CACHE.get(key)
  const count = raw ? Number(raw) || 0 : 0
  if (count >= max) return true
  if (countWhenAnswered) c.set('attempt', { key, count: count + 1, windowSeconds })
  else await c.env.CACHE.put(key, String(count + 1), { expirationTtl: windowSeconds })
  return false
}

// KV takes one write a second for a key, so a reset's attempt is written once, when its answer is known: refuseReset takes it back before that.
async function countResetAttempt(c: any, next: () => Promise<void>) {
  try { await next() } finally {
    const attempt = c.get('attempt') as { key: string; count: number; windowSeconds: number } | null | undefined
    try {
      if (attempt) await c.env.CACHE.put(attempt.key, String(attempt.count), { expirationTtl: attempt.windowSeconds })
    } catch (error) { console.error('[reset] the attempt could not be counted', (error as Error)?.message || error) }
  }
}
app.use('/reset-data', countResetAttempt)
app.use('/reset-section', countResetAttempt)
app.use('/factory-reset', countResetAttempt)

/** Refuses a reset whose full backup is not complete yet. */
async function denyUnlessBackupReady(c: any, action: string, seen: SeenShop) {
  let backup
  try {
    backup = await createBackupForReset(c.env)
  } catch (error) {
    return c.json({ success: false, error: `${action} aborted: could not create a backup first (${(error as Error).message || 'unknown error'}). No data was changed.` }, 500)
  }
  if (backup.ready) return denyUnlessRestorable(c, String(backup.key || ''), seen)
  return refuseReset(c, 'reset_backup_not_ready', 'The pictures of the backup are still being copied. Nothing was deleted. Try again in a few minutes.', { copied: backup.copied, total: backup.total })
}

/** A backup that cannot be brought back is none: the reset deletes nothing. */
async function denyUnlessRestorable(c: any, key: string, { counted }: SeenShop) {
  const refusal = await readBackBackup(c.env, key, counted).catch((error: Error) => error)
  if (!refusal) return null
  await discardBackup(c.env, key)
  if (refusal instanceof RestoreRefusedError && refusal.code === RESTORE_DATA_CHANGED_CODE) return resetFailed(c, new Error('reset_shop_changed'), '')
  console.error('[reset] the backup could not be restored', refusal.message)
  return refuseReset(c, 'reset_backup_not_restorable', 'This backup could not be restored. Nothing was deleted.', { reason: refusal.message })
}

// ---------------------------------------------------------------------------
// Reset business data.
// mode='sales'    -> clear transactional data (sales, returns, stock movements); zero stock
// mode='products' -> delete products + their own branch/batch stock and images;
//                    KEEP sales/returns/movements (all already store their own
//                    product_name/price snapshot, so they stay accurate and
//                    readable with no product row behind them) and everything
//                    else (customers, suppliers, contacts, settings, users,
//                    branches). Forces a fresh backup first -- see below.
//                    Three independent, additive toggles let the caller also
//                    fold in the movement/audit trail, sales & returns,
//                    and/or the stored image files themselves into the SAME
//                    atomic delete -- default (all false) keeps this mode's
//                    original narrow behavior unchanged for any existing
//                    caller that never sends them:
//                      includeMovements -> also delete inventory_movements,
//                        stock_row_moves, stock_transfers
//                      includeSales     -> also delete sales, sale_items,
//                        returns, return_items, and both *_batch_allocations
//                        tables
//                      includeImages    -> also delete the specific R2
//                        objects referenced by the products/product_images
//                        rows being removed (collected BEFORE the D1 delete
//                        runs, since the rows won't exist to read from
//                        after). This is a TARGETED delete of exactly the
//                        keys this reset's own products touched -- never a
//                        blanket 'uploads/' prefix wipe (that's what
//                        Factory Reset / mode='all' already do, and stays
//                        their job, not this toggle's). Restored -- an
//                        earlier session removed this flag entirely and the
//                        removal shipped without updating
//                        scripts/test-reset-products-pure.cjs, which still
//                        asserted the old contract and was quietly failing;
//                        re-added because the user explicitly asked for
//                        "products delete doesn't affect wired images,
//                        only when choosing delete images does it delete."
//                    Customers, suppliers, delivery_contacts, branches,
//                    categories, units, settings, and users are never
//                    touched by any of the three toggles -- this mode is
//                    scoped to "products and what only exists because of
//                    products", never contacts, same as its no-toggle
//                    behavior always was.
// mode='all'      -> also remove products, contacts, custom fields, import
//                    jobs, and file-library assets (file_assets, so no D1
//                    row is left pointing at an R2 object the 'uploads/'
//                    cleanup below just deleted); keep settings/users/branches
//
// All three modes force a fresh backup first (Part 248) -- 'products' had
// this from the start; 'sales'/'all' were missing it until Part 248, a real
// gap since they delete strictly more than 'products' does.
//
// Every mode also needs the caller's current password (denyUnlessCurrentPassword).
// ---------------------------------------------------------------------------
type ResetDataBody = {
  mode?: string
  includeMovements?: boolean
  includeSales?: boolean
  includeImages?: boolean
  confirm?: string
  acknowledged?: boolean
  currentPassword?: unknown
}

app.post('/reset-data', async (c) => {
  const denied = await denyUnlessRestorePermission(c)
  if (denied) return denied
  if (await rateLimited(c, 'reset_data', 5, 600, true)) {
    return c.json({ error: 'Too many reset attempts. Wait a few minutes and try again.' }, 429)
  }

  const body = await c.req.json<ResetDataBody>().catch(() => ({}) as ResetDataBody)
  const mode = body.mode === 'all' ? 'all' : body.mode === 'products' ? 'products' : 'sales'
  const phrase = mode === 'all' ? 'DELETE ALL DATA' : mode === 'products' ? 'RESET PRODUCTS' : 'RESET SALES'
  const confirmationDenied = denyUnlessResetConfirmed(c, body, phrase)
  if (confirmationDenied) return confirmationDenied
  const passwordDenied = await denyUnlessCurrentPassword(c, body, 403)
  if (passwordDenied) return passwordDenied
  const includeMovements = mode === 'products' && body.includeMovements === true
  const includeSales = mode === 'products' && body.includeSales === true
  const includeImages = mode === 'products' && body.includeImages === true
  // Refuse rather than half-delete. Each image delete is one external
  // subrequest and Free allows 50 per invocation, so a reset asking to
  // delete more than maxImageDeletesPerReset files would leave the rest
  // orphaned in R2 with no second pass to collect them -- the request that
  // knows about them is the one that just ended. Paid keeps the existing
  // "deleted N, left M" behaviour because 500 fits its budget.
  if (includeImages && resolvePlanTier(c.env) === 'free') {
    return c.json({
      success: false,
      error: 'Deleting the image files as part of a products reset is not available on the Cloudflare free plan: one request cannot delete enough of them to finish the job, and a partial delete would leave orphaned files behind. Reset without the image option, then remove the files from the Library.',
      code: 'reset_images_unavailable_free',
    }, 400)
  }
  const db = getDb(c.env)
  const user = c.get('user')

  if (mode === 'products') {
    // ONE list, used for both the backup and the delete. Deriving them
    // separately is how a scoped backup ends up unable to undo the reset
    // it was taken for, so the toggles extend this array and both steps
    // read it.
    //
    // Table list + ordering for the base set lives in
    // lib/coreDataInvariants.ts's PRODUCTS_RESET_TABLES (also what the
    // regression test runs against), not duplicated here.
    const tablesToClear: string[] = [...PRODUCTS_RESET_TABLES]

    // Optional add-on: movement/audit trail. Off by default (kept) --
    // all three tables already store their own product_name/branch_name
    // snapshot, so they stay accurate and readable even after the
    // product row is gone.
    if (includeMovements) {
      tablesToClear.push('inventory_movements', 'stock_row_moves', 'stock_transfers')
    }

    // Optional add-on: sales & returns. Off by default (kept) -- same
    // denormalization reasoning (product_name/applied_price/cost_price
    // all stored at time of sale), so Dashboard/Sales stats stay accurate
    // whether or not this toggle is used. Allocation tables are listed
    // first since they reference sale_items/return_items.
    if (includeSales) {
      tablesToClear.unshift(...RESET_LOCKED_SALE_TABLES, 'sale_record_events', 'return_mutation_receipts', 'return_create_receipts', 'return_create_guards')
      tablesToClear.push(
        'return_replacement_items',
        'return_item_batch_allocations',
        'sale_item_batch_allocations',
        'return_items',
        'returns',
        'sale_items',
        'sales',
      )
    }

    tablesToClear.push('action_history')

    const tooLarge = await denyUnlessResetFits(c, tablesToClear)
    if (tooLarge) return tooLarge

    // Hard prerequisite, not a checkbox: a fresh backup must actually
    // succeed before any delete runs. If this throws, the whole request
    // aborts here -- nothing below has touched the database yet.
    //
    // SCOPED to the tables this reset will actually clear, not the whole
    // database. The full createCloudflareBackup walks all ~34 backup
    // tables and lists every object in the R2 bucket, and running that in
    // front of the reset is what produced the reported
    // `POST /api/system/reset-data - Exceeded CPU Limit`: the request died
    // inside the backup, before touching any data, so the reset never ran
    // at all. /reset-section hit the identical wall and was fixed the
    // identical way; this mode was simply missed.
    //
    // Correctness is not traded for the speed: a backup covering exactly
    // what is about to be deleted is precisely what is needed to undo it,
    // and restore already handles a partial table set (see
    // createSectionBackup's own comment). What it does NOT cover is the
    // rest of the database -- which this reset does not touch either.
    const seen = await seenBeforeBackup(c, db, tablesToClear)
    if (seen instanceof Response) return seen
    try {
      const backup = await createSectionBackup(c.env, tablesToClear, 'manual')
      const refused = await denyUnlessRestorable(c, backup.key, seen)
      if (refused) return refused
    } catch (error) {
      return c.json({
        success: false,
        error: `Reset aborted: could not create a backup first (${(error as Error).message || 'unknown error'}). No data was changed.`,
      }, 500)
    }

    try {
      // includeImages: collect the exact R2 keys this reset's own rows
      // reference BEFORE the D1 delete runs below (the rows won't exist to
      // read from afterward). Two source columns -- products.image_path
      // (the primary/cover image) and product_images.image_path (gallery
      // rows) -- sanitized through the same sanitizeMediaPath() every other
      // image reference in this codebase goes through, then deduped and
      // stripped of their leading slash to match the bare 'uploads/...' key
      // shape deleteObject()/files.ts's own delete route already use.
      // When includeImages is false (the default), this list is simply
      // never collected and R2 is never touched, same as before.
      let imageKeysToDelete: string[] = []
      if (includeImages) {
        const [productRows, galleryRows] = await Promise.all([
          db.prepare('SELECT image_path FROM products WHERE image_path IS NOT NULL AND image_path != \'\'').all<{ image_path: string }>(),
          db.prepare('SELECT image_path FROM product_images WHERE image_path IS NOT NULL AND image_path != \'\'').all<{ image_path: string }>(),
        ])
        const rawPaths = [...productRows, ...galleryRows].map((r) => r.image_path)
        imageKeysToDelete = sanitizeMediaList(rawPaths).map((p) => p.replace(/^\/+/, ''))
      }

      const deletes = resetDeleteStatements(await presentResetTables(db, tablesToClear))
      await runReset(db, deletes, user, seen.still)
      // Deliberately NOT touched by either toggle: customers, suppliers,
      // delivery_contacts, custom_fields, import job history, and every
      // settings/user/branch/category/unit table.
      //
      // rfid_events / rfid_session_items also left untouched (nullable
      // product_id, closer to a scan-history log than live state) --
      // BUT unlike the tables above, neither stores its own product_name
      // snapshot, so a dangling product_id there may show as a blank/lost
      // reference in the RFID admin screen rather than a readable
      // historical row. Flagged, not fixed -- needs a look at how that
      // screen actually renders a missing product before deciding whether
      // these two should follow rfid_tags instead.

      // R2 cleanup for this mode is best-effort and ONLY runs when
      // includeImages was explicitly true -- same "D1 correctness is
      // load-bearing, R2 cleanup is best-effort" split factory-reset uses:
      // a partial R2 failure here never rolls back or fails the D1 delete
      // that already succeeded, it's just reported back to the caller.
      const imageDeleteErrors: string[] = []
      if (imageKeysToDelete.length) {
        // A promotion or a setting may show the same picture.
        try {
          const shown = shownUploadKeys(await uploadTextsInUse(db), imageKeysToDelete)
          imageKeysToDelete = imageKeysToDelete.filter((key) => !shown.has(key))
        } catch (error) {
          imageKeysToDelete = []
          imageDeleteErrors.push(`pictures kept: ${(error as Error).message}`)
        }
      }
      let imagesDeleted = 0
      // Tier-aware shadow: the module-level constant keeps its Paid 500,
      // while a Free deployment gets the number that actually fits Free's
      // 50-external-subrequest ceiling (each delete is one subrequest).
      // See lib/planTier.ts's maxImageDeletesPerReset.
      const imageDeleteCap = getPlanLimits(c.env).maxImageDeletesPerReset
      const imagesOverCap = Math.max(0, imageKeysToDelete.length - imageDeleteCap)
      if (includeImages && imageKeysToDelete.length) {
        const goneNames: string[] = []
        for (const key of imageKeysToDelete.slice(0, imageDeleteCap)) {
          try {
            await deleteObject(c.env.ASSETS, key)
            imagesDeleted += 1
            goneNames.push(key.replace(/^uploads\//, ''))
          } catch (error) {
            imageDeleteErrors.push(`${key}: ${(error as Error).message || 'unknown error'}`)
          }
        }
        try {
          await db.prepare('DELETE FROM file_assets WHERE stored_name IN (SELECT value FROM json_each(@gone))').run({ gone: JSON.stringify(goneNames) })
        } catch (error) {
          imageDeleteErrors.push(`Library rows: ${(error as Error).message}`)
        }
      }

      // Thumbnails of the originals just deleted (one bulk delete, never throws).
      if (includeImages && imageKeysToDelete.length) {
        const variantKeys = variantKeysForUploadKeys(imageKeysToDelete.slice(0, imageDeleteCap))
        if (variantKeys.length) await deleteObjectsBulk(c.env.ASSETS, variantKeys)
      }

      const productResetLabelParts = ['products, batches, and branch/batch stock deleted']
      if (includeMovements) productResetLabelParts.push('movement/audit history deleted')
      if (includeSales) productResetLabelParts.push('sales and returns deleted')
      if (includeImages) productResetLabelParts.push(`${imagesDeleted} image file(s) deleted`)

      await audit(c.env, user?.id ?? null, actorSnapshot(user), 'reset_data', 'system', null, {
        label: `Products reset - ${productResetLabelParts.join('; ')}`,
        ...figuresGone(seen),
        mode,
        includeMovements,
        includeSales,
        includeImages,
        imageFilesDeleted: includeImages ? imagesDeleted : undefined,
        imageFilesLeftOverCap: imagesOverCap || undefined,
        imageDeleteErrors: imageDeleteErrors.length || undefined,
      })

      // The loaded proposals name products by number; the file holds nothing that outlives them.
      await removeProposals(c.env.ASSETS).catch((error) => console.error('[reset] product proposals were not removed', error))

      await rotateEpochAfterReset(c.env, 'reset-data')
      await bumpVersion(c.env, 'products')
      c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'reset', mode }))
      c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'reset', mode }))
      if (includeMovements || includeSales) {
        c.executionCtx.waitUntil(broadcast(c.env, 'sales', { action: 'reset', mode }))
        c.executionCtx.waitUntil(broadcast(c.env, 'returns', { action: 'reset', mode }))
      }

      const keptParts = []
      if (!includeSales) keptParts.push('sales, returns')
      if (!includeMovements) keptParts.push('movements')
      if (!includeImages) keptParts.push('stored product image files')
      keptParts.push('contacts')
      const keptSuffix = keptParts.length ? `${keptParts.join(', ')} and everything else kept.` : 'Everything else kept.'

      return c.json({
        success: true,
        message: `Products reset complete - products, their received dates, and their branch stock deleted${includeMovements ? ', movement/audit history deleted' : ''}${includeSales ? ', sales and returns deleted' : ''}${includeImages ? `, ${imagesDeleted} image file(s) deleted` : ''}. ${keptSuffix} A fresh backup was taken first.${imagesOverCap ? ` Note: ${imagesOverCap} more image file(s) were left in storage -- a single request cannot delete more than ${imageDeleteCap}. They are no longer referenced by any product and can be removed from the Library.` : ''}${imageDeleteErrors.length ? ` Note: ${imageDeleteErrors.length} image file(s) failed to delete from storage (the database was still updated correctly).` : ''}`,
      })
    } catch (error) {
      return resetFailed(c, error, 'Reset failed')
    }
  }

  const tooLarge = await denyUnlessResetFits(c)
  if (tooLarge) return tooLarge

  // Same hard prerequisite as mode='products' above, extended to
  // mode='sales'/'all' -- the spec this was built against ("force a fresh
  // backup snapshot and confirm it completed before the delete is allowed
  // to proceed") was never actually scoped to just one mode, and these two
  // delete strictly more data than 'products' does. Previously only
  // 'products' had this gate, a real gap: a failed/missing backup let
  // 'sales' and 'all' proceed with no safety net at all. Same pattern --
  // unless the backup is complete, nothing below has touched the database
  // yet.
  // The last three lose rows too, by statements of their own (below).
  const toClear = [...SALES_RESET_TABLES, 'action_history', ...(mode === 'all' ? [...FULL_RESET_EXTRA_TABLES, 'delivery_contacts', 'file_assets', 'pending_actions'] : [])]
  const seen = await seenBeforeBackup(c, db, toClear)
  if (seen instanceof Response) return seen
  const backupDenied = await denyUnlessBackupReady(c, 'Reset', seen)
  if (backupDenied) return backupDenied

  try {
    const tables = await presentResetTables(db, mode === 'all' ? [...SALES_RESET_TABLES, ...FULL_RESET_EXTRA_TABLES] : SALES_RESET_TABLES)
    let keptFiles: number[] = []
    if (mode === 'all') {
      const files = await db.prepare('SELECT id, stored_name, public_path FROM file_assets').all<{ id: number; stored_name: string; public_path: string }>()
      const shown = uploadNamesShown(await uploadTextsInUse(db, tables), files.flatMap(uploadAssetNames))
      keptFiles = files.filter((file) => uploadAssetNames(file).some((name) => shown.has(name))).map((file) => file.id)
    }
    const statements: ResetStatement[] = [
      ...resetDeleteStatements(tables),
      // The Library keeps the pictures that settings, accounts and promotions show; their files stay too (below).
      ...(mode === 'all' ? [{
        sql: 'DELETE FROM file_assets WHERE id NOT IN (SELECT value FROM json_each(@kept))',
        params: { kept: JSON.stringify(keptFiles) },
      }, { sql: "DELETE FROM pending_actions WHERE section NOT IN ('fees', 'branches')" }] : []),
      // Expenses survive both modes, so a driver one of them names stays (same rule as the Delivery contacts section reset).
      ...(mode === 'all' ? [{ sql: RESET_UNUSED_DELIVERY_CONTACTS_SQL }] : [
        { sql: 'UPDATE branch_stock SET quantity = 0, rfid_confirmed_qty = 0' },
        { sql: 'UPDATE branch_batch_stock SET quantity = 0' },
        { sql: 'UPDATE products SET stock_quantity = 0' },
      ]),
      { sql: 'DELETE FROM action_history' },
    ]

    await runReset(db, statements, user, seen.still)

    // mode 'all' wipes the import tables in `statements` above; the two BULK
    // members (import_job_rows, import_job_source_rows) live on the separate
    // import-staging DB (see lib/db.ts), so the DELETEs above hit only the
    // main DB's now-empty shells -- clear the real staging on its own DB.
    // No-op in single-DB environments where db.staging === db.
    const resetSweepErrors: string[] = []
    if (mode === 'all') {
      try {
        await db.staging.batch([
          { sql: `DELETE FROM import_job_rows` },
          { sql: `DELETE FROM import_job_source_rows` },
        ])
      } catch (error) {
        resetSweepErrors.push(`import staging: ${(error as Error).message}`)
      }
    }

    if (mode === 'all') {
      await removeProposals(c.env.ASSETS).catch((error) => resetSweepErrors.push(`product proposals: ${(error as Error).message}`))
      // Best-effort R2 cleanup -- not part of the atomic D1 batch (R2 has no
      // transactional link to D1), so failures here are logged but never
      // block the data reset from reporting success.
      //
      // Bug fixed here: this previously only cleaned 'imports/' (the raw
      // CSV/ZIP files a bulk import uploaded), never 'uploads/' (product
      // images, file-library assets, avatars). Since mode='all' deletes
      // every `products` row, `file_assets` row, etc. from D1, the R2
      // objects those rows pointed at became orphaned -- silently
      // undeletable garbage that survives a "full data reset" forever
      // (confirmed by checking the bucket directly: uploads/ objects were
      // still present after a full reset with no products left to
      // reference them). factory-reset already cleaned both prefixes;
      // reset-data was just missing the 'uploads/' one.
      //
      // **Gap found in Part 237, FIXED in Part 248:** the comment above
      // assumed `file_assets` rows got deleted too, but they didn't --
      // `statements` above now includes `DELETE FROM file_assets` for
      // exactly this reason. `file_assets` and `product_images` both store
      // their objects under the same flat `uploads/` prefix (confirmed
      // against `routes/files.ts`'s upload handler), so this blanket prefix
      // wipe now matches D1 state: no `file_assets` row is left pointing at
      // an object this cleanup just deleted. mode='products' below still
      // deliberately does NOT reuse this blanket-prefix pattern -- it never
      // touches `file_assets` at all, so it collects and deletes only the
      // specific keys the rows it's actually removing pointed to.
      //
      // K4: chunked BULK deletes (deleteObjectsBulk) -- one subrequest per
      // 1,000 keys instead of one per object. The old per-object
      // Promise.all here was unbounded in both concurrency and subrequest
      // count, so a large catalog could blow the invocation's subrequest
      // ceiling AFTER the D1 wipe above had already committed. Still
      // non-fatal (orphaned R2 objects don't affect app correctness), but
      // failures are now counted in the audit record instead of vanishing.
      // variants/ = thumbnails derived from uploads/ (lib/imageVariantStore.ts); leaving them
      // behind would keep the wiped photos reachable at /uploads/_v/...
      const kept = new Set<string>()
      let texts: string[] | null = null
      try {
        texts = await uploadTextsInUse(db)
      } catch (error) {
        resetSweepErrors.push(`pictures kept: ${(error as Error).message}`)
      }
      for (const prefix of ['uploads/', 'variants/', 'imports/']) {
        if (!texts && prefix !== 'imports/') continue
        try {
          const keys = (await listObjects(c.env.ASSETS, prefix)).map((o) => o.key)
          if (texts && prefix === 'uploads/') {
            const shown = [...shownUploadKeys(texts, keys)]
            for (const key of [...shown, ...variantKeysForUploadKeys(shown)]) kept.add(key)
          }
          const result = await deleteObjectsBulk(c.env.ASSETS, keys.filter((key) => !kept.has(key)))
          resetSweepErrors.push(...result.errors.map((e) => `${prefix}: ${e}`))
        } catch (error) {
          if (prefix === 'uploads/' && !kept.size) texts = null // which small copies belong to a picture that is shown is not known either
          resetSweepErrors.push(`${prefix}: ${(error as Error).message || 'unknown error'}`)
        }
      }
    }

    // What remains of the table after a full reset is exactly the drivers a surviving expense names.
    const keptDrivers = mode === 'all'
      ? Number((await db.prepare('SELECT COUNT(*) AS n FROM delivery_contacts').get<{ n: number }>())?.n || 0)
      : 0
    const label = mode === 'all'
      ? 'Full data reset - sales, returns, products, and contacts cleared'
      : 'Sales reset - sales, returns, and stock cleared'
    await audit(c.env, user?.id ?? null, actorSnapshot(user), 'reset_data', 'system', null, { label, mode, ...figuresGone(seen, keptDrivers), r2Errors: resetSweepErrors.length || undefined, kept_referenced: keptDrivers || undefined })

    // Notify every connected page/device (Dashboard, Products, Inventory,
    // Sales, POS, Branches, Returns) that their data just changed out from
    // under them -- this is a destructive full-table wipe, so stale
    // cached/displayed numbers here would be actively misleading, not just
    // momentarily behind. Previously this route never broadcast or
    // invalidated the products search cache at all.
    await rotateEpochAfterReset(c.env, 'reset-data')
    await bumpVersion(c.env, 'products')
    c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'reset', mode }))
    c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'reset', mode }))
    c.executionCtx.waitUntil(broadcast(c.env, 'sales', { action: 'reset', mode }))
    c.executionCtx.waitUntil(broadcast(c.env, 'returns', { action: 'reset', mode }))
    if (mode === 'all') {
      c.executionCtx.waitUntil(broadcast(c.env, 'customers', { action: 'reset', mode }))
      c.executionCtx.waitUntil(broadcast(c.env, 'suppliers', { action: 'reset', mode }))
    }

    return c.json({
      success: true,
      message: mode === 'all'
        ? `Reset complete - sales, returns, products, and contacts deleted${keptDrivers ? ` (${keptDrivers} delivery contact(s) kept because expenses still name them)` : ''}. Settings, users, and branches kept.`
        : 'Sales reset - sales, returns, and stock cleared. Products and contacts kept.',
      keptCount: keptDrivers,
    })
  } catch (error) {
    return resetFailed(c, error, 'Reset failed')
  }
})

// ---------------------------------------------------------------------------
// Reset a single, safe, self-contained section: Customers, Suppliers,
// Delivery Contacts, or Audit Log. Each one is a plain `DELETE FROM` on its
// own table (Customers also clears `customer_share_submissions`, which
// exists only because of a specific customer -- same "follows its parent,
// not independently meaningful" reasoning PRODUCTS_RESET_TABLES already
// uses for a product's own batches/branch-stock rows). None of these four
// ever needs a cascade: every table that references them (sales, returns,
// loyalty_point_adjustments) already stores its own denormalized name/
// phone/address snapshot at time of transaction (Part 262), so a dangling
// customer/supplier *_id stays readable. Delivery contacts are the exception:
// sales and fees also LINK to them by id (Deliveries report, fee list, a sale's
// driver edit), so that section deletes only drivers no sale or fee names and
// reports how many were kept (lib/contactDeleteGuard.ts).
//
// Deliberately a SEPARATE endpoint from /reset-data above rather than a
// 4th/5th/6th/7th value folded into that route's `mode` union -- these are
// simple, single-purpose, no-toggle deletes with none of reset-data's
// interacting options (includeMovements/includeSales/includeImages), and
// keeping them apart means this endpoint can never regress the existing,
// already-load-bearing reset-data contract just by adding a section here.
// Users is deliberately NOT one of the three sections this endpoint
// supports -- Part 262 found it needs real product decisions first (does
// it exclude the acting admin's own row, does it force-invalidate other
// users' sessions, does it need the same reseed factory-reset calls) that
// aren't guessable from the backlog note's wording alone.
// ---------------------------------------------------------------------------
// The audit log is not resettable: wiping it needed only backup_restore (security audit P2-d). Pruning goes through the
// retention route, which keeps the keep-forever classes.
const AUDIT_LOG_RESET_REMOVED_CODE = 'audit_log_reset_removed'
const RESETTABLE_SECTIONS = ['customers', 'suppliers', 'delivery_contacts'] as const
type ResettableSection = typeof RESETTABLE_SECTIONS[number]

const SECTION_CONFIG: Record<ResettableSection, { tables: string[]; label: string; phrase: string; broadcastChannel: import('../durable-objects/broadcastHub').BroadcastChannel | null }> = {
  customers: { tables: ['customer_share_submissions', 'customers'], label: 'Customers', phrase: 'RESET CUSTOMERS', broadcastChannel: 'customers' },
  suppliers: { tables: ['suppliers'], label: 'Suppliers', phrase: 'RESET SUPPLIERS', broadcastChannel: 'suppliers' },
  delivery_contacts: { tables: ['delivery_contacts'], label: 'Delivery contacts', phrase: 'RESET DELIVERY CONTACTS', broadcastChannel: 'deliveryContacts' },
}

type ResetSectionBody = { section?: string; confirm?: string; acknowledged?: boolean; currentPassword?: unknown }

app.post('/reset-section', async (c) => {
  const denied = await denyUnlessRestorePermission(c)
  if (denied) return denied
  if (await rateLimited(c, 'reset_section', 10, 600, true)) {
    return c.json({ error: 'Too many reset attempts. Wait a few minutes and try again.' }, 429)
  }

  const body = await c.req.json<ResetSectionBody>().catch(() => ({}) as ResetSectionBody)
  const section = body.section as ResettableSection
  if (body.section === 'audit_log') {
    return c.json({ success: false, code: AUDIT_LOG_RESET_REMOVED_CODE, error: 'The audit log can no longer be reset. Old entries are pruned from the audit log retention settings.' }, 410)
  }
  if (!RESETTABLE_SECTIONS.includes(section)) {
    return c.json({ error: `Unknown section. Must be one of: ${RESETTABLE_SECTIONS.join(', ')}` }, 400)
  }
  const config = SECTION_CONFIG[section]
  const confirmationDenied = denyUnlessResetConfirmed(c, body, config.phrase)
  if (confirmationDenied) return confirmationDenied
  const passwordDenied = await denyUnlessCurrentPassword(c, body, 403)
  if (passwordDenied) return passwordDenied

  const db = getDb(c.env)
  const user = c.get('user')

  const tooLarge = await denyUnlessResetFits(c, config.tables)
  if (tooLarge) return tooLarge

  // Same hard prerequisite as every mode on /reset-data -- a fresh backup
  // must actually succeed before any delete runs. Deliberately a lightweight
  // `createSectionBackup` scoped to just this section's own tables, NOT the
  // full `createCloudflareBackup` -- see createSectionBackup's own comment
  // in backup.ts. The full backup's whole-database dump + R2 asset listing
  // was measured to exceed the Worker's CPU limit on a store with real
  // sales history, for a reset that only ever deletes 1-2 small tables.
  const seen = await seenBeforeBackup(c, db, config.tables)
  if (seen instanceof Response) return seen
  try {
    const backup = await createSectionBackup(c.env, config.tables, 'manual')
    const refused = await denyUnlessRestorable(c, backup.key, seen)
    if (refused) return refused
  } catch (error) {
    return c.json({
      success: false,
      error: `Reset aborted: could not create a backup first (${(error as Error).message || 'unknown error'}). No data was changed.`,
    }, 500)
  }

  try {
    await runReset(db, config.tables.map((table) => (section === 'delivery_contacts'
      ? { sql: RESET_UNUSED_DELIVERY_CONTACTS_SQL }
      : { sql: `DELETE FROM "${table}"` })), user, seen.still)
    // Whatever remains of the table is exactly the drivers a sale or fee still names.
    const keptCount = section === 'delivery_contacts'
      ? Number((await db.prepare('SELECT COUNT(*) AS n FROM delivery_contacts').get<{ n: number }>())?.n || 0)
      : 0

    await audit(c.env, user?.id ?? null, actorSnapshot(user), 'reset_data', 'system', null, {
      label: `${config.label} reset - ${config.tables.join(', ')} cleared`,
      mode: `section:${section}`,
      ...figuresGone(seen, keptCount),
      ...(keptCount ? { kept_referenced: keptCount } : {}),
    })

    await rotateEpochAfterReset(c.env, 'reset-section')
    if (config.broadcastChannel) {
      // The version namespace is the section key (the table name every reader keys on), NOT the broadcast channel's spelling ('deliveryContacts'). Awaited before the push.
      await bumpVersion(c.env, section)
      c.executionCtx.waitUntil(broadcast(c.env, config.broadcastChannel, { action: 'reset', section }))
    }

    return c.json({
      success: true,
      message: keptCount
        ? `${config.label} reset complete - ${keptCount} kept because sales or fees still name them. Everything else kept. A fresh backup was taken first.`
        : `${config.label} reset complete - all ${config.label.toLowerCase()} records deleted. Everything else kept. A fresh backup was taken first.`,
      keptCount,
    })
  } catch (error) {
    return resetFailed(c, error, 'Reset failed')
  }
})

// ---------------------------------------------------------------------------
// Finalize migration: the two operator steps from the old-system import
// runbook (Downloads/businessos-migration-aug28/IMPORT-MANIFEST.md) that
// used to be hand-typed `wrangler d1 execute` UPDATEs, surfaced as a
// guarded, backup-first endpoint so nobody edits production D1 by hand.
//
//   step='zero_stock'  -> Manifest Step 4d, part 1. Zero every live count
//                         (branch_stock.quantity + products.stock_quantity)
//                         so the follow-up Add/Update RE-IMPORT of the two
//                         product files lands exactly on the template totals
//                         instead of stacking on top of the history import's
//                         units. The re-import itself is a file upload the
//                         operator does next -- this endpoint only does the
//                         zeroing half that was raw SQL before.
//   step='park_lots'   -> Manifest Step 4e (optional, recommended). Zero the
//                         remaining counts on the historical `Unified stock
//                         import` lots so the POS lot picker skips them (the
//                         old system never tied sales to lots, so their
//                         remaining quantities aren't allocatable). Matches
//                         the manifest's `instr(notes,'Unified stock import')=1`
//                         predicate exactly -- the `Received via product
//                         import` opening lots are deliberately untouched, so
//                         migration 0081's lot-ledger reconcile (Step 4f)
//                         still works and re-running this is a no-op.
//   step='repair_sep23_subtotals' -> One allowlisted, manifest-bound repair
//                         for sale ids 16842-16863. The helper owns every
//                         guard and statement; this route accepts no SQL.
//
// The stock actions are idempotent (the `<> 0` guards mean a second run reports 0
// affected), take a fresh scoped backup first exactly like every reset
// above, and only zero quantities -- no row is ever deleted here.
// ---------------------------------------------------------------------------
const LEGACY_SUBTOTAL_REPAIR_STEP = 'repair_sep23_subtotals'
const GENERAL_CUSTOMER_REPAIR_STEP = 'mark_shared_general_24969'
const MIGRATION_FINALIZE_STEPS = ['zero_stock', 'park_lots', LEGACY_SUBTOTAL_REPAIR_STEP, GENERAL_CUSTOMER_REPAIR_STEP] as const
type MigrationFinalizeStep = typeof MIGRATION_FINALIZE_STEPS[number]

app.get('/shared-general-customer-repair/preview', async (c) => {
  c.header('Cache-Control', 'no-store')
  const denied = await denyUnlessRestorePermission(c)
  if (denied) return denied
  if (await rateLimited(c, 'general_customer_repair_preview', 10, 600)) {
    return c.json({ success: false, error: 'Too many previews. Wait a few minutes and try again.' }, 429)
  }

  const repair = await import('../lib/generalCustomerRepair')
  const user = c.get('user')
  try {
    return c.json(await repair.previewGeneralCustomerRepair(getDb(c.env), {
      id: user?.id,
      name: actorSnapshot(user),
    }))
  } catch (error) {
    if (error instanceof repair.GeneralCustomerRepairValidationError) {
      return c.json({ success: false, error: error.message }, 400)
    }
    if (error instanceof repair.GeneralCustomerRepairConflictError) {
      return c.json({ success: false, error: error.message }, 409)
    }
    return c.json({ success: false, error: 'Could not preview the General customer repair. No data was changed.' }, 500)
  }
})

// The marker repair above is immutable and intentionally preserves the old
// profile row. This follow-up clears only the confirmed legacy membership from
// that already-anonymous shared identity, with its own manifest and receipt.
app.get('/shared-general-customer-membership-repair/preview', async (c) => {
  c.header('Cache-Control', 'no-store')
  const denied = await denyUnlessRestorePermission(c)
  if (denied) return denied
  if (await rateLimited(c, 'general_customer_membership_repair_preview', 10, 600)) {
    return c.json({ success: false, error: 'Too many previews. Wait a few minutes and try again.' }, 429)
  }
  const repair = await import('../lib/generalCustomerMembershipRepair')
  const user = c.get('user')
  try {
    return c.json(await repair.previewGeneralCustomerMembershipRepair(getDb(c.env), { id: user?.id, name: actorSnapshot(user) }))
  } catch (error) {
    if (error instanceof repair.GeneralCustomerMembershipRepairValidationError) return c.json({ success: false, error: error.message }, 400)
    if (error instanceof repair.GeneralCustomerMembershipRepairConflictError) return c.json({ success: false, error: error.message }, 409)
    return c.json({ success: false, error: 'Could not preview the shared General membership repair. No data was changed.' }, 500)
  }
})

app.post('/shared-general-customer-membership-repair/apply', async (c) => {
  c.header('Cache-Control', 'no-store')
  const denied = await denyUnlessRestorePermission(c)
  if (denied) return denied
  const crossOrigin = denyCrossOriginMaintenanceRequest(c, true)
  if (crossOrigin) return crossOrigin
  if (await rateLimited(c, 'general_customer_membership_repair_apply', 5, 600)) {
    return c.json({ success: false, error: 'Too many repair attempts. Wait a few minutes and try again.' }, 429)
  }
  const rawBody = await c.req.text()
  if (new TextEncoder().encode(rawBody).byteLength > 4096) return c.json({ success: false, error: 'Repair request body is too large.' }, 413)
  let body: unknown
  try { body = JSON.parse(rawBody) } catch { return c.json({ success: false, error: 'Repair request must be valid JSON.' }, 400) }
  const repair = await import('../lib/generalCustomerMembershipRepair')
  const db = getDb(c.env)
  const user = c.get('user')
  let plan
  try {
    plan = await repair.prepareGeneralCustomerMembershipRepair(db, body, { id: user?.id, name: actorSnapshot(user) })
  } catch (error) {
    if (error instanceof repair.GeneralCustomerMembershipRepairValidationError) return c.json({ success: false, error: error.message }, 400)
    if (error instanceof repair.GeneralCustomerMembershipRepairConflictError) return c.json({ success: false, error: error.message }, 409)
    return c.json({ success: false, error: 'Could not validate the shared General membership repair. No data was changed.' }, 500)
  }
  if (plan.outcome === 'apply') {
    try { await createSectionBackup(c.env, ['customers', 'action_history', 'audit_logs'], 'manual') }
    catch { return c.json({ success: false, error: 'Aborted: could not create the customer repair backup first. No data was changed.' }, 500) }
  }
  const beforeToken = await repair.readGeneralCustomerMembershipRepairCacheToken(c.env)
  try {
    const result = await repair.applyGeneralCustomerMembershipRepair(db, plan)
    const refresh = await repair.refreshGeneralCustomerMembershipRepair(c.env, beforeToken, (promise) => c.executionCtx.waitUntil(promise))
    return c.json({
      success: true,
      outcome: result.outcome,
      affected: { customers: result.changedCustomers },
      verification_pending: result.verification_pending,
      ...refresh,
      message: result.outcome === 'applied'
        ? 'Cleared the legacy membership from the shared General customer. Sales and links were preserved.'
        : 'This exact shared General membership repair was already applied. No customer, history or audit row changed.',
    })
  } catch (error) {
    if (error instanceof repair.GeneralCustomerMembershipRepairConflictError) return c.json({ success: false, error: error.message }, 409)
    return c.json({ success: false, error: 'Shared General membership repair failed. The atomic batch changed no data.' }, 500)
  }
})

app.get('/sale-not-paid-stock-recovery-20260909/preview', async (c) => {
  c.header('Cache-Control', 'no-store')
  const denied = await denyUnlessRestorePermission(c)
  if (denied) return denied
  if (await rateLimited(c, 'sale_not_paid_stock_recovery_preview', 10, 600)) {
    return c.json({ success: false, error: 'Too many Not Paid stock correction previews. Wait a few minutes and try again.' }, 429)
  }
  const recovery = await import('../lib/saleNotPaidStockRecovery')
  const user = c.get('user')
  try {
    return c.json(await recovery.previewSaleNotPaidStockRecovery(getDb(c.env), {
      id: user?.id,
      name: actorSnapshot(user),
    }))
  } catch (error) {
    if (error instanceof recovery.SaleNotPaidStockRecoveryValidationError) {
      return c.json({ success: false, error: error.message }, 400)
    }
    if (error instanceof recovery.SaleNotPaidStockRecoveryConflictError) {
      return c.json({ success: false, error: error.message }, 409)
    }
    return c.json({ success: false, error: 'Could not preview the fixed Not Paid stock correction. No data was changed.' }, 500)
  }
})

app.post('/sale-not-paid-stock-recovery-20260909/apply', async (c) => {
  c.header('Cache-Control', 'no-store')
  const denied = await denyUnlessRestorePermission(c)
  if (denied) return denied
  const crossOrigin = denyCrossOriginMaintenanceRequest(c, true)
  if (crossOrigin) return crossOrigin
  const advertisedBytes = Number(c.req.header('Content-Length') || 0)
  if (Number.isFinite(advertisedBytes) && advertisedBytes > 4096) {
    return c.json({ success: false, error: 'Not Paid stock correction request body is too large.' }, 413)
  }
  if (await rateLimited(c, 'sale_not_paid_stock_recovery_apply', 5, 600)) {
    return c.json({ success: false, error: 'Too many Not Paid stock correction attempts. Wait a few minutes and try again.' }, 429)
  }
  const rawBody = await c.req.text()
  if (new TextEncoder().encode(rawBody).byteLength > 4096) {
    return c.json({ success: false, error: 'Not Paid stock correction request body is too large.' }, 413)
  }
  let body: unknown
  try { body = JSON.parse(rawBody) } catch { return c.json({ success: false, error: 'Not Paid stock correction request must be valid JSON.' }, 400) }

  const recovery = await import('../lib/saleNotPaidStockRecovery')
  const db = getDb(c.env)
  const user = c.get('user')
  let plan
  try {
    plan = await recovery.prepareSaleNotPaidStockRecovery(db, body, {
      id: user?.id,
      name: actorSnapshot(user),
    })
  } catch (error) {
    if (error instanceof recovery.SaleNotPaidStockRecoveryValidationError) {
      return c.json({ success: false, error: error.message }, 400)
    }
    if (error instanceof recovery.SaleNotPaidStockRecoveryConflictError) {
      return c.json({ success: false, error: error.message }, 409)
    }
    return c.json({ success: false, error: 'Could not validate the fixed Not Paid stock correction. No data was changed.' }, 500)
  }

  if (plan.outcome === 'apply') {
    try {
      await createSectionBackup(c.env, recovery.SALE_NOT_PAID_STOCK_RECOVERY_BACKUP_TABLES, 'manual')
    } catch {
      return c.json({ success: false, error: 'Aborted: could not create the Not Paid stock correction backup first. No data was changed.' }, 500)
    }
  }

  try {
    const result = await recovery.applySaleNotPaidStockRecovery(db, plan)
    // W3 Slice A round 2 (F2): the bump (stock too, this moves stock) is awaited BEFORE the response, and the broadcasts follow it in waitUntil,
    // so a peer is never told while the old version is still current. bumpVersions never rejects, so "did it work" is read from the version
    // tokens themselves, before and after (as lib/generalCustomerRepair.ts does).
    const cacheNamespaces = ['sales', 'products', 'stock']
    const readTokens = async () => { try { return await getVersionsWithFallback(c.env, cacheNamespaces) } catch { return null } }
    const tokensBefore = await readTokens()
    await bumpVersions(c.env, cacheNamespaces)
    const tokensAfter = await readTokens()
    // An unreadable counter answers a fresh random token on every read, so it would always "differ": it never proves an invalidation (review N3).
    const readable = (tokens: string[] | null): tokens is string[] => tokens !== null && !tokens.some(isUnsafeVersion)
    const cacheInvalidated = readable(tokensBefore) && readable(tokensAfter) && tokensBefore.every((token, index) => token !== tokensAfter[index])
    const refreshPending = !cacheInvalidated
    c.executionCtx.waitUntil(Promise.allSettled([
      broadcast(c.env, 'sales', { action: 'update', recovery: recovery.SALE_NOT_PAID_STOCK_RECOVERY_TARGET }),
      broadcast(c.env, 'products', { action: 'update', recovery: recovery.SALE_NOT_PAID_STOCK_RECOVERY_TARGET }),
    ]))
    return c.json({
      ...result,
      verification_pending: Boolean(result.verification_pending),
      cache_invalidated: cacheInvalidated,
      refresh_pending: refreshPending,
      broadcast_requested: true,
      message: result.outcome === 'applied'
        ? 'Corrected the three Not Paid sales to hold their four recovered items in one guarded transaction.'
        : 'This exact Not Paid stock correction was already applied. No sale, allocation, stock, movement, audit, history or backup row changed; cache refresh was retried.',
    })
  } catch (error) {
    if (error instanceof recovery.SaleNotPaidStockRecoveryUncertainError) {
      return c.json({
        success: false,
        outcome: 'uncertain',
        operation_id: error.operationId,
        manifest_sha256: error.manifestSha256,
        verification_pending: true,
        cache_invalidated: false,
        refresh_pending: true,
        broadcast_requested: false,
        message: error.message,
      }, 202)
    }
    if (error instanceof recovery.SaleNotPaidStockRecoveryConflictError) {
      return c.json({ success: false, error: error.message }, 409)
    }
    return c.json({ success: false, error: 'Not Paid stock correction failed before a durable receipt was recorded. No correction was applied.' }, 500)
  }
})

app.get('/legacy-subtotal-repair/preview', async (c) => {
  c.header('Cache-Control', 'no-store')
  const denied = await denyUnlessRestorePermission(c)
  if (denied) return denied
  if (await rateLimited(c, 'subtotal_repair_preview', 10, 600)) {
    return c.json({ success: false, error: 'Too many previews. Wait a few minutes and try again.' }, 429)
  }
  const repair = await import('../lib/legacySubtotalRepair')
  const user = c.get('user')
  try {
    return c.json(await repair.previewLegacySubtotalRepair(getDb(c.env), { id: user?.id, name: actorSnapshot(user) }))
  } catch (error) {
    if (error instanceof repair.LegacySubtotalRepairValidationError || error instanceof repair.LegacySubtotalRepairConflictError) {
      return c.json({ success: false, error: 'The fixed 22-sale cohort is not in the expected unrepaired state. No data was changed; inspect the recorded repair and current sale data.' }, 409)
    }
    return c.json({ success: false, error: 'Could not preview the subtotal repair. No data was changed.' }, 500)
  }
})

app.post('/finalize-migration', async (c) => {
  const denied = await denyUnlessRestorePermission(c)
  if (denied) return denied
  const crossOrigin = denyCrossOriginMaintenanceRequest(c, false)
  if (crossOrigin) return crossOrigin
  if (await rateLimited(c, 'finalize_migration', 10, 600)) {
    return c.json({ error: 'Too many attempts. Wait a few minutes and try again.' }, 429)
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const step = body.step as MigrationFinalizeStep
  if (!MIGRATION_FINALIZE_STEPS.includes(step)) {
    return c.json({ error: `Unknown step. Must be one of: ${MIGRATION_FINALIZE_STEPS.join(', ')}` }, 400)
  }

  const db = getDb(c.env)
  const user = c.get('user')

  if (step === GENERAL_CUSTOMER_REPAIR_STEP) {
    const missingOrigin = denyCrossOriginMaintenanceRequest(c, true)
    if (missingOrigin) return missingOrigin
    const repair = await import('../lib/generalCustomerRepair')
    let plan
    try {
      plan = await repair.prepareGeneralCustomerRepair(db, body, {
        id: user?.id,
        name: actorSnapshot(user),
      })
    } catch (error) {
      if (error instanceof repair.GeneralCustomerRepairValidationError) {
        return c.json({ success: false, error: error.message }, 400)
      }
      if (error instanceof repair.GeneralCustomerRepairConflictError) {
        return c.json({ success: false, error: error.message }, 409)
      }
      return c.json({ success: false, error: 'Could not validate the General customer repair request. No data was changed.' }, 500)
    }

    // Exact replay contains no customer mutation and therefore needs no new
    // backup. A prepared apply cannot reach its atomic D1 batch until this
    // customers-only snapshot succeeds.
    if (plan.outcome === 'apply') {
      try {
        await createSectionBackup(c.env, repair.GENERAL_CUSTOMER_REPAIR_BACKUP_TABLES, 'manual')
      } catch (error) {
        return c.json({
          success: false,
          error: 'Aborted: could not create the customers backup first. No data was changed.',
        }, 500)
      }
    }

    try {
      const result = await repair.applyGeneralCustomerRepair(db, plan)
      // Capture the comparison token only after D1 has resolved to applied or
      // exact replay. An unrelated pre-commit version advance must never be
      // mistaken for this repair's successful invalidation.
      const beforeToken = await repair.readGeneralCustomerRepairCacheToken(c.env)
      const refresh = await repair.refreshGeneralCustomerRepair(c.env, beforeToken, (promise) => c.executionCtx.waitUntil(promise))
      return c.json({
        success: true,
        outcome: result.outcome,
        affected: { customers: result.changedCustomers },
        verification_pending: result.verification_pending,
        ...refresh,
        message: result.outcome === 'applied'
          ? 'Marked customer 24969 as the shared General checkout identity. Its profile and linked history were preserved, and a fresh customers backup was taken first.'
          : 'This exact General customer repair was already applied. No customer row or backup changed; the cache refresh was retried.',
      })
    } catch (error) {
      if (error instanceof repair.GeneralCustomerRepairConflictError) {
        return c.json({ success: false, error: error.message }, 409)
      }
      return c.json({ success: false, error: 'General customer repair failed. The atomic batch changed no data.' }, 500)
    }
  }

  if (step === LEGACY_SUBTOTAL_REPAIR_STEP) {
    // Loaded only for this one-off path so the long-lived finalize actions and
    // their small pure harness do not acquire an unrelated runtime dependency.
    const repair = await import('../lib/legacySubtotalRepair')
    let plan
    try {
      plan = await repair.prepareLegacySubtotalRepair(body, { id: user?.id, name: actorSnapshot(user) })
    } catch (error) {
      if (error instanceof repair.LegacySubtotalRepairValidationError) {
        return c.json({ success: false, error: error.message }, 400)
      }
      return c.json({ success: false, error: 'Could not validate the subtotal repair request. No data was changed.' }, 500)
    }

    try {
      await createSectionBackup(c.env, repair.LEGACY_SUBTOTAL_REPAIR_BACKUP_TABLES, 'manual')
    } catch (error) {
      return c.json({
        success: false,
        error: `Aborted: could not create a backup first (${(error as Error).message || 'unknown error'}). No data was changed.`,
      }, 500)
    }

    try {
      const result = await repair.applyLegacySubtotalRepair(db, plan)
      // A verified replay also heals a lost post-commit refresh. This repair
      // changes sales only; do not invalidate inventory or announce stock work.
      await bumpVersion(c.env, 'sales')
      c.executionCtx.waitUntil(broadcast(c.env, 'sales', { action: 'update', repair: LEGACY_SUBTOTAL_REPAIR_STEP }))
      return c.json({
        success: true,
        outcome: result.outcome,
        affected: { sales: result.changedSales },
        plan_id: plan.planId,
        manifest_sha256: plan.manifestSha256,
        message: result.outcome === 'applied'
          ? 'Repaired the guarded 22-sale legacy subtotal cohort. A fresh backup was taken first.'
          : 'This exact guarded subtotal repair was already applied; no sale changed. A fresh backup was taken before verification.',
      })
    } catch (error) {
      if (error instanceof repair.LegacySubtotalRepairConflictError) {
        return c.json({ success: false, error: error.message }, 409)
      }
      return c.json({ success: false, error: 'Subtotal repair failed. The atomic batch changed no data.' }, 500)
    }
  }

  const passwordDenied = await denyUnlessCurrentPassword(c, body, 403)
  if (passwordDenied) return passwordDenied

  if (step === 'zero_stock' || step === 'park_lots') {
    return c.json({
      success: false,
      code: 'migration_stock_finalize_unavailable',
      error: 'This migration action is unavailable because stock changes must preserve their history. No data was changed. Use a recorded stock adjustment.',
    }, 409)
  }

  // Same hard prerequisite as every reset: a fresh, scoped backup must
  // succeed before any write runs, so the operation is always undoable.
  const backupTables = step === 'zero_stock' ? ['branch_stock', 'products'] : ['branch_batch_stock']
  try {
    await createSectionBackup(c.env, backupTables, 'manual')
  } catch (error) {
    return c.json({
      success: false,
      error: `Aborted: could not create a backup first (${(error as Error).message || 'unknown error'}). No data was changed.`,
    }, 500)
  }

  try {
    if (step === 'zero_stock') {
      const branchRows = await db.prepare('SELECT COUNT(*) AS n FROM branch_stock WHERE quantity <> 0').get<{ n: number }>()
      const productRows = await db.prepare('SELECT COUNT(*) AS n FROM products WHERE stock_quantity <> 0').get<{ n: number }>()
      // One atomic batch: either both live-count tables zero or neither does,
      // so the catalog is never left half-zeroed if the request is cut off.
      await db.batch([
        { sql: 'UPDATE branch_stock SET quantity = 0 WHERE quantity <> 0' },
        { sql: 'UPDATE products SET stock_quantity = 0 WHERE stock_quantity <> 0' },
      ])
      const affected = { branch_stock: branchRows?.n ?? 0, products: productRows?.n ?? 0 }

      await audit(c.env, user?.id ?? null, actorSnapshot(user), 'finalize_migration', 'system', null, {
        label: `Migration finalize: zeroed live stock (${affected.branch_stock} branch-stock rows, ${affected.products} products)`,
        step,
      })
      await bumpVersions(c.env, ['products', 'inventory'])
      c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'reset', step }))
      c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'reset', step }))

      return c.json({
        success: true,
        affected,
        message: `Live stock zeroed (${affected.branch_stock} branch-stock rows, ${affected.products} products). Now re-import the two product files (Add / Update) so totals land on the template. A fresh backup was taken first.`,
      })
    }

    // step === 'park_lots'
    const parkable = await db.prepare(
      "SELECT COUNT(*) AS n FROM branch_batch_stock WHERE quantity <> 0 AND batch_id IN (SELECT id FROM product_batches WHERE instr(notes, 'Unified stock import') = 1)",
    ).get<{ n: number }>()
    await db.prepare(
      "UPDATE branch_batch_stock SET quantity = 0 WHERE quantity <> 0 AND batch_id IN (SELECT id FROM product_batches WHERE instr(notes, 'Unified stock import') = 1)",
    ).run()
    const affected = { branch_batch_stock: parkable?.n ?? 0 }

    await audit(c.env, user?.id ?? null, actorSnapshot(user), 'finalize_migration', 'system', null, {
      label: `Migration finalize: parked ${affected.branch_batch_stock} historical lot rows`,
      step,
    })
    await bumpVersions(c.env, ['products', 'inventory'])
    c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'reset', step }))
    c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'reset', step }))

    return c.json({
      success: true,
      affected,
      message: `Parked ${affected.branch_batch_stock} historical row(s) — the POS picker will now skip un-allocatable "Unified stock import" received dates. A fresh backup was taken first.`,
    })
  } catch (error) {
    return c.json({ success: false, error: (error as Error).message || 'Finalize migration failed' }, 500)
  }
})

// ---------------------------------------------------------------------------
// Factory reset: wipe everything (all business data, users, roles, settings,
// uploaded files), then reseed a default org/branch/roles/admin so the
// operator isn't locked out. Same two-phase shape as the original backend
// (backend/src/routes/system/index.ts) -- wipe inside a batch, then call
// ensureCoreDataInvariants() -- ported to D1's async batch API, with
// dropAllCustomTables() added because this Worker (unlike the original)
// creates real per-row `CREATE TABLE` DDL for user-defined tables that a
// plain DELETE from custom_tables would leave orphaned.
//
// Server-side guards (FX-sec, 27 Sep 2026). This used to run for any
// backup_restore holder on a bodiless POST: the typed phrase lived only in
// the browser, no password was asked, no backup was taken, and the response
// carried the reseeded admin password. The wipe now needs ALL of, in order:
//   1. administrator control -- not merely backup_restore;
//   2. body.confirm === 'FACTORY RESET' (FACTORY_RESET_CONFIRM_PHRASE);
//   3. the caller's current password (lib/currentPasswordGuard.ts, the same
//      failure-only allowance as the profile save and Google unlink);
//   4. a seed admin password configured (BUSINESS_OS_ADMIN_PASSWORD) --
//      the wipe deletes every user, so without one nobody could sign in;
//   5. a full backup completed first, pictures included (createBackupForReset),
//      the same forced-backup rule /reset-data's sales and all modes follow.
// Each refusal happens before anything is touched.
// ---------------------------------------------------------------------------
export const FACTORY_RESET_CONFIRM_PHRASE = 'FACTORY RESET'

app.post('/factory-reset', async (c) => {
  const user = c.get('user')
  const denied = await denyUnlessRestorePermission(c)
  if (denied) return denied
  const adminDenied = await denyUnlessAdministrator(c, isAdminControlUser(user))
  if (adminDenied) return adminDenied
  // Matches backend's factory-reset rate limit (2 attempts / 30 minutes) --
  // deliberately tighter than reset-data's 5/10min since this is the more
  // destructive of the two.
  if (await rateLimited(c, 'factory_reset', 2, 30 * 60, true)) {
    return c.json({ error: 'Too many factory reset attempts. Wait a few minutes and try again.' }, 429)
  }

  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  if (body?.confirm !== FACTORY_RESET_CONFIRM_PHRASE) {
    return c.json({ success: false, error: `Type ${FACTORY_RESET_CONFIRM_PHRASE} to confirm. No data was changed.`, code: 'factory_reset_confirm_required' }, 400)
  }
  if (body.acknowledged !== true) return c.json({ success: false, error: 'Acknowledge the reset warning before confirming. No data was changed.', code: 'reset_acknowledgement_required' }, 400)
  const passwordDenied = await denyUnlessCurrentPassword(c, body, 400)
  if (passwordDenied) return passwordDenied

  const db = getDb(c.env)

  if (!resolveSeedAdminPassword(c.env)) {
    return c.json({
      success: false,
      error: 'Factory reset is unavailable: no seed admin password is configured (BUSINESS_OS_ADMIN_PASSWORD), so nobody could sign in after the reset. No data was changed.',
      code: 'factory_reset_seed_unavailable',
    }, 409)
  }
  const tooLarge = await denyUnlessResetFits(c)
  if (tooLarge) return tooLarge

  const seen = await seenBeforeBackup(c, db, FACTORY_RESET_TABLES)
  if (seen instanceof Response) return seen
  const backupDenied = await denyUnlessBackupReady(c, 'Factory reset', seen)
  if (backupDenied) return backupDenied

  try {
    await runReset(db, resetDeleteStatements(await presentResetTables(db, FACTORY_RESET_TABLES)), user, seen.still)
    // From here on everything is gone: what still fails is reported, and never keeps the first account from being made anew.
    const r2Errors: string[] = []
    const stillToClear = async (what: string, clear: () => Promise<unknown>) => {
      try { await clear() } catch (error) { r2Errors.push(`${what}: ${(error as Error).message || 'unknown error'}`) }
    }
    let droppedCustomTables: string[] = []
    await stillToClear('custom tables', async () => { droppedCustomTables = await dropAllCustomTables(c.env) })
    // The two bulk import-staging tables live on the separate import-staging DB
    // (see lib/db.ts); FACTORY_RESET_TABLES' DELETE of import_job_rows hits only
    // the main DB's empty shell, so clear the real staging on its own DB. No-op
    // in single-DB environments.
    await stillToClear('import staging', () => db.staging.batch([
      { sql: `DELETE FROM import_job_rows` },
      { sql: `DELETE FROM import_job_source_rows` },
    ]))

    const invariants = await ensureCoreDataInvariants(c.env)

    // Best-effort R2 cleanup, same non-fatal spirit as reset-data above --
    // R2 has no transactional link to D1, so a partial failure here is
    // logged in the response but never blocks the reset from reporting
    // success (the D1 wipe + reseed is the part that must not half-finish).
    let deletedObjectCount = 0
    // K4: chunked BULK deletes, same reasoning as reset-data's sweep above
    // (one subrequest per 1,000 keys; the old per-object Promise.all was
    // unbounded). deletedObjectCount now counts actual successes, not the
    // listing size.
    // variants/ = thumbnails derived from uploads/ (lib/imageVariantStore.ts); leaving them
    // behind would keep the wiped photos reachable at /uploads/_v/...
    await stillToClear('product proposals', () => removeProposals(c.env.ASSETS))
    for (const prefix of ['uploads/', 'variants/', 'imports/']) {
      try {
        const objects = await listObjects(c.env.ASSETS, prefix)
        const result = await deleteObjectsBulk(c.env.ASSETS, objects.map((o) => o.key))
        deletedObjectCount += result.deleted
        r2Errors.push(...result.errors.map((e) => `${prefix}: ${e}`))
      } catch (error) {
        r2Errors.push(`${prefix}: ${(error as Error).message || 'unknown error'}`)
      }
    }

    await audit(c.env, user?.id ?? null, actorSnapshot(user), 'factory_reset', 'system', null, {
      label: 'Factory reset completed',
      ...figuresGone(seen),
      droppedCustomTables: droppedCustomTables.length,
      deletedObjectCount,
      r2Errors: r2Errors.length || undefined,
      adminUserCreated: invariants.adminUserCreated,
    })

    await rotateEpochAfterReset(c.env, 'factory-reset')
    await closeLiveConnections(c.env, null)

    return c.json({
      success: true,
      message: 'Factory reset complete. All data and images wiped. A fresh backup was taken first. Sign in as admin with the configured seed admin password.',
      // The password is never echoed (FX-sec). The seed is the operator's
      // own BUSINESS_OS_ADMIN_PASSWORD secret (or the documented local-dev
      // one), which the guard above requires to exist -- the operator
      // already holds it, so returning it only put it in a response body.
      admin: { username: 'admin', password: null, created: invariants.adminUserCreated },
      r2CleanupErrors: r2Errors.length ? r2Errors : undefined,
    })
  } catch (error) {
    return resetFailed(c, error, 'Factory reset failed')
  }
})

// ---------------------------------------------------------------------------
// K4: orphan import-staging cleanup. Job-scoped rows whose import_jobs row
// no longer exists -- left behind by the pre-K4 per-job delete, which
// skipped half the ledgers (signatures, commits, guards, groups, image
// plans). The Phase-0 audit measured these among the ~193MB of staging.
//
// Per the locked execution plan this cleanup is NEVER automatic: the
// default is a dry-run report; deleting requires BOTH dry_run:false and
// force:true in the body, and the operator is told to take a backup first.
// The ongoing retention sweep (lib/importRetention.ts) prevents NEW
// orphans, so this endpoint is a one-time-ish repair, not a schedule.
// ---------------------------------------------------------------------------
app.post('/import-retention/orphans', async (c) => {
  const denied = await denyUnlessRestorePermission(c)
  if (denied) return denied
  const user = c.get('user')
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const apply = body?.dry_run === false && body?.force === true
  if (apply) {
    const passwordDenied = await denyUnlessCurrentPassword(c, body, 403)
    if (passwordDenied) return passwordDenied
  }
  const report = await cleanOrphanImportStaging(c.env, { apply })
  if (apply) {
    await audit(c.env, user?.id ?? null, actorSnapshot(user), 'import_orphan_staging_clean', 'system', null, {
      tables: report.tables,
      r2Keys: report.r2Keys,
      r2Deleted: report.r2Deleted,
      r2Errors: report.r2Errors?.length || undefined,
    })
  }
  return c.json({
    success: true,
    dry_run: !apply,
    ...(apply ? {} : { note: 'Dry run only. Take a backup, then re-send with dry_run:false, force:true and your currentPassword to delete these rows.' }),
    ...report,
  })
})

// ---------------------------------------------------------------------------
// Data integrity check & repair.
// ---------------------------------------------------------------------------
app.get('/verify-integrity', async (c) => {
  const user = c.get('user')
  if (!hasPermission(user, 'backup') && !hasPermission(user, 'drive_credentials')) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  try {
    const cursor = parseIntegrityCursor(c.req.query('part'), c.req.query('after'))
    if (!cursor) return c.json({ success: false, error: 'part must be counts, returnState or stockSum, and after a whole number (counts takes no after)' }, 400)
    const limits = getPlanLimits(c.env)
    const result = await runIntegrityPart(c.env, cursor, { salesPerRequest: limits.integritySalesPerRequest, productsPerRequest: limits.integrityProductsPerRequest })
    return c.json({ ...result, success: true })
  } catch (error) {
    const errorId = crypto.randomUUID()
    console.error('[worker] verify-integrity failed', errorId, error)
    return c.json({ success: false, errorId, error: `The integrity check could not finish. Reference: ${errorId}` }, 500)
  }
})

app.post('/repair-integrity', async (c) => {
  const user = c.get('user')
  const permissionDenied = await denyUnlessRepairPermission(c, hasPermission(user, 'backup_restore'))
  if (permissionDenied) return permissionDenied
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const passwordDenied = await denyUnlessCurrentPassword(c, body, 403)
  if (passwordDenied) return passwordDenied
  // F5: the stock repair commits in its own step, and a later step may still throw. Whatever the outcome, an attempted repair moves the versions
  // before the answer: bumped on success when it repaired something, and in the catch below when it did not get that far.
  let bumped = false
  try {
    const result = await runDataIntegrityCheck(c.env, true)
    if (result.repairs > 0) {
      // W1: the repair rewrites stock quantities (and sale return states), so the cache versions every list keys on move now, before the answer.
      bumped = true
      await bumpVersions(c.env, ['products', 'stock', 'sales'])
      await audit(c.env, user?.id ?? null, actorSnapshot(user), 'repair', 'data-integrity', null, {
        repairs: result.repairs,
        errors: result.errors.length,
      })
    }
    return c.json({ ...result, success: true })
  } catch (error) {
    if (!bumped) await bumpVersions(c.env, ['products', 'stock', 'sales'])
    const refusal = productStockGuardError(error)
    if (refusal) return c.json({ success: false, error: refusal.message, code: refusal.code }, 409)
    return c.json({ success: false, error: `Integrity repair failed: ${(error as Error).message}` }, 500)
  }
})

export default app
