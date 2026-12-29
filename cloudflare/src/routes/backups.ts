import { Hono, type Context } from 'hono'
import type { Env } from '../index'
import { requireAuth, type SessionUser } from '../lib/auth'
import { audit, auditOrThrow, auditRefusalOnce } from '../lib/audit'
import { hasPermission, isAdminControlUser } from '../lib/permissions'
import { getPlanLimits } from '../lib/planTier'
import { denyUnlessCurrentPassword } from '../lib/destructiveStepUp'
import {
  CLOUDFLARE_BACKUP_KEEP,
  createCloudflareBackup,
  getSystemJob,
  linkCloudflareBackupJob,
  listCloudflareBackups,
  finishesStoppedRestore,
  planCloudflareRestore,
  pruneCloudflareBackups,
  RESTORE_IMPORT_OPEN_CODE,
  RESTORE_IMPORT_OPEN_TEXT,
  RestoreRefusedError,
  RestoreTooLargeError,
  restoreCloudflareBackup,
  storeSystemJob,
  validateCloudflareBackup,
} from '../lib/backup'
import { beginMaintenance, endMaintenance, getMaintenance, updateMaintenance, maintenanceStatus, isHalfRestored, restoreHoldStopped, MaintenanceAdmissionConflictError } from '../lib/maintenance'
import { invalidateCachesAfterMaintenance } from '../lib/cache'
import { rotateDataEpoch } from '../lib/dataEpoch'
import { admitRequestBody, SMALL_BODY_BYTES } from '../lib/requestBodyGuard'

type BackupsApp = { Bindings: Env; Variables: { user: SessionUser } }
type BackupsContext = Context<BackupsApp>
const app = new Hono<BackupsApp>()

app.use('*', requireAuth)
// Legacy gates every backup endpoint behind the `backup` permission -- this
// Worker only checked requireAuth (any logged-in user), which is a real gap:
// any staff account could trigger/list backups or (via the restore path
// further below) roll the whole database back. Router-wide gate here
// covers list/export/dry-run-validate; the actual destructive restore
// branch below additionally requires `backup_restore` specifically -- see
// lib/permissions.ts's comment on why that key deliberately does NOT fall
// back from plain `backup` the way it used to. Without that extra check,
// granting someone "Backup export" (sensitivity: high, meant for e.g. an
// ops person who just needs to download backups) silently also granted
// full database restore/wipe power (sensitivity: critical in the Roles
// UI) -- confirmed and fixed this session, not a hypothetical.
const NO_BACKUP_PERMISSION_ANSWER = { error: 'You do not have permission to perform this action' }

// A refusal needs no permission to provoke, so only the two real restore routes leave a row for an account with no `backup` permission, keyed
// on a fixed route name (never the requested path, which that account chooses), once per account, route and reason per window. The routes are matched by the router itself, so the case and
// trailing-slash rules are the router's. Every other path under /api/backups is refused 403 below without a row.
const RESTORE_ROUTE = '/api/backups'
const MAINTENANCE_CLEAR_ROUTE = '/api/backups/maintenance/clear'

// The restore type is read once from the body, admitted within the small-body limit first (a larger body is not parsed and is not recorded).
// Never a clone of the request: this account's body is not admitted anywhere else (index.ts leaves it to this gate).
async function bodyNamesRestore(c: any): Promise<boolean> {
  if (await admitRequestBody(c, SMALL_BODY_BYTES)) return false
  const body = (await c.req.json().catch(() => ({}))) as { type?: unknown } | null
  return String(body?.type || '').trim() === 'import-folder'
}

function refuseWithoutBackupPermission(namesRestore: (c: any) => Promise<boolean>) {
  return async (c: any, next: () => Promise<void>) => {
    if (hasPermission(c.get('user'), 'backup')) return next()
    if (await namesRestore(c)) await auditRefusedRestore(c, 'restore_permission_required')
    return c.json(NO_BACKUP_PERMISSION_ANSWER, 403)
  }
}

app.post('/', refuseWithoutBackupPermission(bodyNamesRestore))
app.post('/maintenance/clear', refuseWithoutBackupPermission(async () => true))

app.use('*', async (c, next) => {
  if (!hasPermission(c.get('user'), 'backup')) return c.json(NO_BACKUP_PERMISSION_ANSWER, 403)
  return next()
})

const withRemovedRows = (message: string, result: { removedRowsMessage?: string }) =>
  result.removedRowsMessage ? `${message}. ${result.removedRowsMessage}` : message

function completedJob(message: string, result: Record<string, unknown>) {
  const id = crypto.randomUUID()
  return {
    id,
    status: 'completed',
    progress: 100,
    message,
    result,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
}

app.get('/', async (c) => {
  const items = await listCloudflareBackups(c.env)
  return c.json({
    items,
    total: items.length,
    schedule: {
      runtime: 'cloudflare-workers',
      // Daily after close (owner 12 Nov 2026): once per Cambodia business date, at the first heavy tick
      // at or after this local hour. intervalHours stays for older readers of this response.
      intervalHours: 24,
      cadence: 'daily-after-close',
      afterHourLocal: getPlanLimits(c.env).scheduledBackupAfterHourLocal,
      keep: CLOUDFLARE_BACKUP_KEEP,
      keepScheduled: getPlanLimits(c.env).scheduledBackupKeep,
      destination: 'R2 business-os-assets-apac/backups/cloudflare/',
    },
  })
})

// A running restore (a sign of life within RESTORE_SILENT_MS) is neither cleared nor replaced, whoever asks. The English is the language pack's.
const RESTORE_STILL_RUNNING = { code: 'restore_still_running', error: 'A restore is running. Wait until it is finished. Nothing was changed.' }
const RESTORE_NOT_COMPLETE = { code: 'restore_not_complete', error: 'The last restore stopped before it finished. Only the same backup or a complete one can finish it. Nothing was changed.' }

type StoppedRestore = NonNullable<Parameters<typeof isHalfRestored>[0]>

/** What this shop, whatever the set, has against a restore at this moment. The dry run and the restore both ask here. */
async function shopRefusesRestore(env: Env, sourceDir: string, stopped: StoppedRestore | undefined): Promise<{ status: 409 | 503; code: string; error: string } | null> {
  if (stopped && isHalfRestored(stopped)) {
    // Every import that is open now is one the stopped run put back: its hold has refused new ones since it began.
    return await finishesStoppedRestore(env, sourceDir, stopped.backupKey) ? null : { status: 409, ...RESTORE_NOT_COMPLETE }
  }
  // Imports and bulk deletes write from their queue, outside the request gate: an open one would write into the restore. The same question as
  // lib/maintenance.ts admitHold, which has the last word.
  const open = await env.DB.prepare(`SELECT (SELECT COUNT(*) FROM import_jobs WHERE status IN ('pending','queued','running','analyzing','approved','applying','cancelling')
    OR julianday(lease_expires_at) > julianday('now')) + (SELECT COUNT(*) FROM bulk_delete_jobs WHERE status IN ('pending','processing')) AS n`).first<{ n: number }>().catch(() => null)
  // Unknown is not idle.
  if (!open || !Number.isSafeInteger(open.n) || open.n < 0) {
    return { status: 503, code: 'import_status_unavailable', error: 'Import activity could not be verified. No restore was started. Try again after the import service is available.' }
  }
  return open.n ? { status: 409, code: RESTORE_IMPORT_OPEN_CODE, error: RESTORE_IMPORT_OPEN_TEXT } : null
}

// Maintenance state (slice C). GET is under the router-wide `backup` gate --
// seeing that a restore is running isn't destructive. Clearing is: it lets
// writes back into a possibly half-restored database, so it demands the
// same `backup_restore` permission as the restore itself, and an explicit
// force flag so no client clears it as a reflex.
app.get('/maintenance', async (c) => {
  const maintenance = await getMaintenance(c.env)
  return c.json({ maintenance: maintenanceStatus(maintenance) })
})

async function auditRefusedRestore(c: any, reason: string) {
  const user = c.get('user')
  const route = c.req.path.endsWith('/maintenance/clear') ? MAINTENANCE_CLEAR_ROUTE : RESTORE_ROUTE
  await auditRefusalOnce(c.env, Number(user?.id) || null, user?.username || null, route, reason)
}

app.post('/maintenance/clear', async (c) => {
  const user = c.get('user')
  if (!hasPermission(user, 'backup_restore')) {
    await auditRefusedRestore(c, 'restore_permission_required')
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = (await c.req.json<{ force?: boolean; currentPassword?: unknown }>().catch(() => ({}))) as { force?: boolean; currentPassword?: unknown }
  const maintenance = await getMaintenance(c.env)
  if (!maintenance) return c.json({ cleared: true, wasSet: false })
  if (maintenance.mode !== 'restore') return c.json({ cleared: false, code: 'maintenance_active',
    error: 'Restore controls cannot clear this maintenance hold.', maintenance: maintenanceStatus(maintenance) }, 503)
  if (body.force !== true) {
    return c.json({
      error: 'Clearing maintenance re-opens writes on a database whose restore did not finish. '
        + 'Pass force: true only if you accept the half-restored state (or restart the restore instead).',
      maintenance: maintenanceStatus(maintenance),
    }, 400)
  }
  if (!restoreHoldStopped(maintenance)) return c.json({ cleared: false, ...RESTORE_STILL_RUNNING, maintenance: maintenanceStatus(maintenance) }, 409)
  // Forcing the hold off re-opens writes on a half-restored database, so it asks for what the restore asked for.
  const passwordDenied = await denyUnlessCurrentPassword(c, body, 403)
  if (passwordDenied) return passwordDenied
  // Caches filled while the database was half-restored must not outlive the hold: the data epoch moves first, and if it cannot
  // move the hold stays (CACHE-LIFECYCLE R2, R4).
  try { await rotateDataEpoch(c.env, { settle: true }) } catch (error) {
    console.error('[backups] data epoch not rotated; maintenance stays on', (error as Error)?.message || error)
    return c.json({ cleared: false, code: 'data_epoch_not_rotated', error: 'The cache epoch could not be rotated, so maintenance was not cleared. Try again.' }, 503)
  }
  const cleared = await endMaintenance(c.env, null, { force: true, expectedRevision: maintenance.revision })
  if (!cleared) return c.json({ cleared: false, code: 'maintenance_changed',
    error: 'Maintenance changed while clearing it. Inspect the current state before trying again.' }, 409)
  await invalidateCachesAfterMaintenance(c.env, 'backups')
  await audit(c.env, user.id, user.username || null, 'update', 'backup', 'maintenance-clear', {
    cleared_state: maintenanceStatus(maintenance),
  })
  return c.json({ cleared: true, wasSet: true })
})

// A locked phone or a closed tab ends the request, and the platform may stop its work with it. waitUntil lets a run that is nearly done go on
// for up to 30 seconds more.
function finishWithoutCaller(run: (c: BackupsContext) => Promise<Response>) {
  return (c: BackupsContext) => {
    const answer = run(c)
    try { c.executionCtx.waitUntil(answer.then(() => {}, () => {})) } catch { /* no execution context outside the Worker */ }
    return answer
  }
}

app.post('/', finishWithoutCaller(async (c) => {
  const user = c.get('user')
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const type = String(body.type || '').trim()
  if (type === 'export-folder' || type === 'export-cloudflare' || !type) {
    if (!isAdminControlUser(user)) return c.json({ error: 'Only an administrator can export an unredacted database backup.', code: 'admin_required' }, 403)
  } else if (type === 'import-folder') {
    if (!isAdminControlUser(user)) {
      await auditRefusedRestore(c, 'restore_admin_required')
      return c.json({ error: 'Only an administrator can restore a database backup.', code: 'admin_required' }, 403)
    }
    if (!hasPermission(user, 'backup_restore')) {
      await auditRefusedRestore(c, 'restore_permission_required')
      return c.json({ error: 'You do not have permission to perform this action' }, 403)
    }
  } else {
    return c.json({ error: `Unsupported backup action: ${type}` }, 400)
  }
  const state = await getMaintenance(c.env)
  // A half-restored database is not backed up either: that set would push out a good one (retention keeps the newest two).
  if (state && (state.mode !== 'restore' || type !== 'import-folder')) return c.json({ code: 'maintenance_active',
    error: 'Maintenance is in progress. Backup writes are unavailable until it finishes.', maintenance: maintenanceStatus(state) }, 503)
  try {
    if (type === 'export-folder' || type === 'export-cloudflare' || !type) {
      const backup = await createCloudflareBackup(c.env, 'manual')
      const retention = await pruneCloudflareBackups(c.env, CLOUDFLARE_BACKUP_KEEP)
      const jobId = crypto.randomUUID()
      const totalAssets = backup.summary.assetCount
      const copiedAssets = backup.summary.assetsBackedUp
      const running = backup.status === 'copying'
      const failed = backup.status === 'partial'
      const job = await storeSystemJob(c.env, {
        id: jobId,
        status: running ? 'running' : failed ? 'failed' : 'completed',
        progress: running && totalAssets ? Math.max(5, Math.min(99, Math.round((copiedAssets / totalAssets) * 100))) : 100,
        message: running
          ? `Cloudflare backup copying assets (${copiedAssets}/${totalAssets})`
          : failed
            ? 'Cloudflare backup manifest was created, but full asset coverage requires the backup queue.'
            : 'Cloudflare backup finalized',
        error: failed ? 'Full asset backup is unavailable because BACKUP_QUEUE is not configured.' : null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        result: {
          success: !failed,
          packageId: backup.name,
          backupKey: backup.key,
          backup,
          retention,
        },
      })
      await linkCloudflareBackupJob(c.env, backup.name.replace(/\.json$/, ''), jobId)
      await audit(c.env, user.id, user.username || null, 'create', 'backup', backup.name, {
        status: backup.status,
        assets_backed_up: copiedAssets,
        asset_count: totalAssets,
      })
      const currentJob = await getSystemJob(c.env, jobId) || job
      return c.json(
        { job_id: currentJob.id, item: currentJob },
        running ? 202 : failed ? 503 : 200,
      )
    }

    if (type === 'import-folder') {
      const sourceDir = String(body.sourceDir || '').trim()
      if (!sourceDir) return c.json({ error: 'Missing backup key or backup file name' }, 400)
      // A stopped restore is run again (or replaced by another backup) by a new restore; a running one is left alone.
      const stoppedRestore = state?.mode === 'restore' && restoreHoldStopped(state) ? state : undefined
      const stillRunning = () => c.json({ ...RESTORE_STILL_RUNNING, maintenance: maintenanceStatus(state) }, 409)
      if (body.dryRun === true) {
        if (state && !stoppedRestore) return stillRunning()
        // Dry-run validation doesn't touch live data -- kept under the
        // router-wide `backup` gate above rather than requiring
        // `backup_restore` too, same reasoning as list/export: someone
        // deciding whether a backup file is valid isn't yet doing anything
        // destructive.
        const validation = await validateCloudflareBackup(c.env, sourceDir)
        const against = validation.restorable ? await shopRefusesRestore(c.env, sourceDir, stoppedRestore) : null
        if (against?.status === 503) return c.json({ code: against.code, error: against.error }, 503)
        if (against) Object.assign(validation, { restorable: false, restoreErrorCode: against.code, restoreError: against.error })
        const job = await storeSystemJob(c.env, completedJob(withRemovedRows('Cloudflare backup validated', validation), {
          success: true,
          packageId: validation.key.replace(/^backups\/cloudflare\//, ''),
          validation,
        }))
        return c.json({ job_id: job.id, item: job })
      }
      // A restore rolls the whole database back, users included, so an
      // administrator with the Restore permission also gives their own password.
      const passwordDenied = await denyUnlessCurrentPassword(c, body, 403)
      if (passwordDenied) return passwordDenied
      if (state && !stoppedRestore) return stillRunning()
      // Before the hold: a restore that cannot finish in one run must not start, and must not leave the shop locked.
      const refused = (error: unknown) => {
        if (!(error instanceof RestoreRefusedError)) throw error
        return c.json({ code: error.code, error: error.message, ...(error instanceof RestoreTooLargeError ? { need: error.need } : {}) }, 409)
      }
      try {
        await planCloudflareRestore(c.env, sourceDir)
      } catch (error) { return refused(error) }
      // One that stopped while it saved the present data has touched nothing: the shop is whole, and any backup may be restored.
      const halfRestored = isHalfRestored(stoppedRestore)
      const against = await shopRefusesRestore(c.env, sourceDir, stoppedRestore)
      if (against) return c.json({ code: against.code, error: against.error, ...(stoppedRestore ? { maintenance: maintenanceStatus(stoppedRestore) } : {}) }, against.status)
      // The restore runs under a write-blocking maintenance flag (lib/maintenance.ts + the index.ts gate) with its progress in the flag: a
      // crash in the middle leaves it on, pointing at where it died, instead of a half-restored database that serves writes.
      let maintenance: Awaited<ReturnType<typeof beginMaintenance>>
      try {
        maintenance = await beginMaintenance(c.env, {
          backupKey: sourceDir,
          startedBy: user.username || String(user.id || 'unknown'),
          replaceStopped: stoppedRestore,
        })
      } catch (error) {
        if (error instanceof MaintenanceAdmissionConflictError) {
          return c.json({ code: 'maintenance_admission_conflict', error: error.message }, 409)
        }
        throw error
      }
      // Entry: whatever the caches hold now describes the database as it is before the restore. If the epoch cannot move,
      // nothing destructive has run, so the hold taken above is released and the restore refused. A hold that replaced a stopped restore's is
      // never released here: that database is still half-restored.
      try { await rotateDataEpoch(c.env) } catch (error) {
        console.error('[backups] data epoch not rotated at restore entry', (error as Error)?.message || error)
        if (halfRestored) await updateMaintenance(c.env, maintenance.token, { phase: 'failed', error: 'The cache epoch could not be rotated. Run the restore again.' })
        if (halfRestored || await endMaintenance(c.env, maintenance.token)) {
          return c.json({ code: 'data_epoch_not_rotated', error: 'The cache epoch could not be rotated. No restore was started.' }, 503)
        }
        throw error
      }
      let restore: Awaited<ReturnType<typeof restoreCloudflareBackup>>
      // restoreCloudflareBackup reports progress only from the deletion phase on, after every refusal it can make has been
      // checked, so "no progress reported" means no row was touched. After a half-done restore the rows were touched before this one began.
      let destructiveStarted = halfRestored
      // The present data is backed up first, or nothing happens. `withoutBackup` is the person's second confirmation, asked for only after that
      // backup could not be made: it is tried once more and may fail, and is not tried again when it already ended the run before this one.
      const presentData = halfRestored ? 'leave' : body.withoutBackup !== true ? 'save' : stoppedRestore ? 'leave' : 'save-if-possible'
      try {
        restore = await restoreCloudflareBackup(c.env, sourceDir, async (progress) => {
          if (progress.phase !== 'saving') destructiveStarted = true
          await updateMaintenance(c.env, maintenance.token, progress)
        }, maintenance.token, presentData)
      } catch (error) {
        // A refusal says that nothing was deleted, also when it came from inside the delete's own transaction (something was saved in between).
        if (error instanceof RestoreRefusedError) destructiveStarted = halfRestored
        // A restore refused before it deleted anything changed nothing, so it must not leave the app write-blocked:
        // release the hold it took and report the refusal. If the release itself fails, the hold stays and says why.
        if (!destructiveStarted && await endMaintenance(c.env, maintenance.token)) return refused(error)
        // Otherwise leave maintenance SET -- the database is half-restored and must
        // not quietly serve writes. Record where it died; the admin either
        // restarts the restore (safe: full delete+reinsert) or force-clears.
        // 'saving' stays when no row was touched: the next restore then still backs up the present data first.
        const message = error instanceof Error ? error.message : 'Restore failed'
        await updateMaintenance(c.env, maintenance.token, { phase: destructiveStarted ? 'failed' : 'saving', error: message })
        throw error
      }
      // A run that finishes a stopped one saves nothing itself: the set with the shop's last real data is the one the stopped run made.
      restore.presentBackup ??= maintenance.presentBackup ?? null
      // The whole database just rolled back to this backup -- the single most
      // consequential action in the app. K10b: its record is part of the
      // operation, written while maintenance still holds every other write
      // (the restored audit_logs are the backup's; owner, 13 Oct: a restore
      // replaces with the backup, so this row is the trail of the restore
      // itself). If it cannot be written the restore is NOT reported done:
      // maintenance stays on (phase failed) until an administrator clears it
      // (POST /maintenance/clear, force) and retries the same restore, a full
      // delete+reinsert that writes the row.
      try {
        await auditOrThrow(c.env, user.id, user.username || null, 'restore', 'backup', sourceDir, {
          restored_key: restore.key,
          present_backup: restore.presentBackup,
          ...(stoppedRestore ? { replaced_stopped_restore: maintenanceStatus(stoppedRestore) } : {}),
        })
      } catch (error) {
        const message = 'Backup data was restored, but the restore could not be recorded in the audit log. Maintenance stays on: clear maintenance, then retry the same restore.'
        await updateMaintenance(c.env, maintenance.token, { phase: 'failed', error: message })
        const job = await storeSystemJob(c.env, { id: crypto.randomUUID(), status: 'failed', progress: 100,
          message, error: message, result: { success: false, data_restored: true, audit_recorded: false, maintenance_released: false, restore },
          created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        console.error('[backups] restore audit failed', (error as Error)?.message || error)
        return c.json({ job_id: job.id, item: job, error: message, code: 'restore_audit_not_recorded', data_restored: true }, 503)
      }
      // The hold is released only after the epoch moved (CACHE-LIFECYCLE R2, R4): a read served during the restore may have filled
      // a cache, and from this point nothing stored before it is reachable. If the epoch cannot move, maintenance stays on. The rotation
      // settles (waits one memo period) so that every isolate keys under the new epoch before reads are admitted again.
      try { await rotateDataEpoch(c.env, { settle: true }) } catch (error) {
        const message = 'Backup data was restored, but the cache epoch could not be rotated. Maintenance stays on: clear maintenance, then retry the same restore.'
        await updateMaintenance(c.env, maintenance.token, { phase: 'failed', error: message })
        const job = await storeSystemJob(c.env, { id: crypto.randomUUID(), status: 'failed', progress: 100,
          message, error: message, result: { success: false, data_restored: true, epoch_rotated: false, maintenance_released: false, restore },
          created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        console.error('[backups] data epoch not rotated before release', (error as Error)?.message || error)
        return c.json({ job_id: job.id, item: job, error: message, code: 'data_epoch_not_rotated', data_restored: true }, 503)
      }
      const maintenanceReleased = await endMaintenance(c.env, maintenance.token)
      if (maintenanceReleased) await invalidateCachesAfterMaintenance(c.env, 'backups')
      if (!maintenanceReleased) {
        await audit(c.env, user.id, user.username || null, 'maintenance_release_failed', 'backup', sourceDir, {
          restored_key: restore.key,
          maintenance_released: false,
        })
        const message = 'Backup data was restored, but maintenance could not be released. Inspect maintenance before allowing writes or retrying the restore.'
        const job = await storeSystemJob(c.env, { id: crypto.randomUUID(), status: 'failed', progress: 100,
          message, error: message, result: { success: false, data_restored: true, maintenance_released: false, restore },
          created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        return c.json({ job_id: job.id, item: job, error: message, code: 'maintenance_not_released', data_restored: true }, 409)
      }
      const job = await storeSystemJob(c.env, completedJob(withRemovedRows('Cloudflare backup restored', restore), {
        success: true,
        packageId: restore.key.replace(/^backups\/cloudflare\//, ''),
        restore,
      }))
      return c.json({ job_id: job.id, item: job })
    }

    return c.json({ error: `Unsupported backup action: ${type}` }, 400)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Backup action failed'
    const job = await storeSystemJob(c.env, {
      id: crypto.randomUUID(),
      status: 'failed',
      progress: 100,
      message,
      error: message,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    if (error instanceof RestoreRefusedError) return c.json({ job_id: job.id, item: job, error: message, code: error.code }, 409)
    return c.json({ job_id: job.id, item: job, error: message }, 500)
  }
}))

export default app
