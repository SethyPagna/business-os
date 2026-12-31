// The queues and the timed jobs. src/index.ts loads this file with the first of them, so that no request pays for their code.
import { getMaintenance } from './lib/maintenance'
import { handleImportQueue, handleImportDeadLetterQueue, handleMediaQueue, handleBackupQueue } from './queue'
import { deliverTelegramShiftOverview, deliverTelegramShiftReport, drainDueTelegramShiftOverviews, isShiftOverviewQueueMessage, isShiftReportQueueMessage } from './lib/telegram'
import { maybeRunScheduledBackup } from './lib/backup'
import { pickHeavyStepIndex, scheduledBackupNightOf } from './lib/backupSchedule'
import { getPlanLimits } from './lib/planTier'
import { planHasFeature } from './lib/productPlan'
import { driveSyncHasNewBackup, driveSyncScheduleDue, recordDriveSyncError } from './lib/googleDrive'
import { checkDriveSyncAuthorizer } from './lib/driveSyncAuthority'
import { enqueueDriveSyncJob } from './lib/driveSyncQueue'
import { maybeRunScheduledAuditLogRetention } from './lib/audit'
import { maybeRunScheduledImportRetention, cleanOrphanImportStaging } from './lib/importRetention'
import { sweepStaleImportIncomingFiles } from './lib/importIncomingFiles'
import { maybeRunScheduledImageAudit } from './lib/imageAudit'
import { maybeRunScheduledEphemeralRetention, EPHEMERAL_RETENTION_GROUPS } from './lib/ephemeralRetention'
import { runSalesDailyRecompute, runSalesDailyReconcile } from './lib/salesDailyCron'
import { reapStalledImportJobs } from './routes/importJobs'
import { runBackground } from './lib/requestMetrics'
import { governorAllowsBackground } from './lib/readBudgetAdmission'
import { loadPlanGrant } from './lib/planPrime'
import { CRON_HEAVY, CRON_ROTATION, CRON_TELEGRAM, UNGATED_STEP_MIN_INTERVAL_MS } from './lib/cronRotation'
import type { RotationStep } from './lib/cronRotation'
import { runScheduledDriveSyncStep } from './lib/driveSyncCron'
import { dispatchCron } from './lib/cronDispatch'
import { settingsRotationStore } from './lib/cronRotationStore'
import { alarmForBackupVisit, alarmForCronVisit, alarmForDailyLimit, alarmForMonth, DAILY_JOB_QUIET_MINUTES, raiseSystemAlarm, refreshAlarmTarget } from './lib/systemAlarm'
import { sendReadsLine } from './lib/readsLine'
import { guardEnvDatabases } from './lib/db'
import { databaseBackendRefusal } from './lib/sql/selectBackend'
import type { Env } from './index'

/**
 * The rotation, in order. Order matters only where noted: stalled imports are
 * reaped before the import retention that prunes them. Each entry is one
 * bounded job; the heavy ones keep their own interval gates and answer
 * `{ skipped }` cheaply when not due. The ids are the health-row keys
 * (GET /api/runtime/cron-health) -- renaming one restarts its history.
 */
export function cronRotationSteps(env: Env, label: (name: string, step: () => Promise<unknown>) => () => Promise<unknown>): RotationStep[] {
  const step = (id: string, run: () => Promise<unknown>, minIntervalMs?: number): RotationStep => ({ id, run: label(id, run), ...(minIntervalMs ? { minIntervalMs } : {}) })
  return [
    step('drive-sync', () => runScheduledDriveSyncStep({
      inPlan: () => planHasFeature(env, 'gdrive'),
      scheduleDue: () => driveSyncScheduleDue(env),
      hasNewBackup: () => driveSyncHasNewBackup(env),
      authorize: () => checkDriveSyncAuthorizer(env),
      recordError: async (message) => {
        await recordDriveSyncError(env, message)
        await raiseSystemAlarm(env, { kind: 'job', job: 'drive-copy' }, { quietMinutes: DAILY_JOB_QUIET_MINUTES })
      },
      enqueue: () => enqueueDriveSyncJob(env, 'scheduled'),
    })),
    step('audit-log-retention', () => maybeRunScheduledAuditLogRetention(env)),
    step('reap-stalled-imports', () => reapStalledImportJobs(env), UNGATED_STEP_MIN_INTERVAL_MS),
    step('import-retention', () => maybeRunScheduledImportRetention(env)),
    step('import-incoming-sweep', () => sweepStaleImportIncomingFiles(env), UNGATED_STEP_MIN_INTERVAL_MS),
    step('orphan-staging-cleanup', () => cleanOrphanImportStaging(env, { apply: true }), UNGATED_STEP_MIN_INTERVAL_MS),
    ...EPHEMERAL_RETENTION_GROUPS.map((group) => step(`ephemeral-retention:${group}`, () => maybeRunScheduledEphemeralRetention(env, group))),
    // The stored daily sales totals (read switch `sales_daily`; OFF answers { skipped } after one switch read): recompute the dirty past days, then the nightly
    // reconcile against the raw records, which quarantines and alerts on a mismatch. Last in the rotation: both are optional to the business.
    // The only background extras the daily allowance governor pauses so far (lib/readBudgetAdmission.ts governorAllowsBackground, the 70% stage).
    step('sales-daily-recompute', async () => ((await governorAllowsBackground(env)) ? runSalesDailyRecompute(env) : { skipped: 'daily-limit' })),
    step('sales-daily-reconcile', async () => ((await governorAllowsBackground(env)) ? runSalesDailyReconcile(env) : { skipped: 'daily-limit' }), getPlanLimits(env).salesDailyReconcileMinIntervalSeconds * 1000),
  ]
}

/**
 * The CPU-heavy steps, on their OWN trigger (CRON_HEAVY, every 3 hours, i.e.
 * hourly-or-slower). Cloudflare gives a cron trigger up to 15 minutes of CPU
 * on Paid when its interval is 1 hour or more (in practice the [limits] cpu_ms
 * cap in wrangler.toml, 5 minutes), but only 30 seconds when it is more
 * frequent (wall time is 15 minutes either way); a full D1 backup and image
 * reprocessing must keep the larger budget, so they cannot ride the 15-minute
 * rotation. Same rule as the rotation: ONE step per invocation, cursor in
 * settings under its own key, so on Free (10 ms) they still never share an
 * invocation.
 *
 * Which step a tick runs is NOT the cursor's alternation any more: the backup
 * is daily after close (owner 12 Nov 2026), so lib/backupSchedule.ts's
 * pickHeavyStepIndex runs it on the first tick at or after the close hour of
 * each Cambodia business date (22:17 local, with the default close hour 21) and
 * every other tick runs the image audit, held to its old 6 h cadence by its own
 * minimum interval. Image audit last: it is the only one optional to the business.
 */
export function cronHeavySteps(env: Env, label: (name: string, step: () => Promise<unknown>) => () => Promise<unknown>): RotationStep[] {
  const step = (id: string, run: () => Promise<unknown>, minIntervalMs?: number): RotationStep => ({ id, run: label(id, run), ...(minIntervalMs ? { minIntervalMs } : {}) })
  // Failed or killed visits already counted tonight, handed to the backup so it can add the failed sets it sees in R2.
  let priorFailuresTonight = 0
  const backup = step('backup', () => maybeRunScheduledBackup(env, Date.now(), undefined, priorFailuresTonight))
  return [
    // maybeRunScheduledBackup answers `incomplete: true` while tonight's set is still copying (or ended failed/partial):
    // runRotationTick then keeps the visit healthy but does not record okAt, so the lane re-selects the backup step on the
    // next heavy tick, which retries only if R2 shows no finalized set.
    {
      ...backup,
      run: async () => {
        const result = await backup.run()
        await alarmForBackupVisit(env, result)
        return result
      },
      attemptWindow: (nowMs) => scheduledBackupNightOf(nowMs, getPlanLimits(env).scheduledBackupAfterHourLocal),
      onClaim: (info) => { priorFailuresTonight = info.windowFailures },
      requiresState: true,
    },
    step('image-audit', () => maybeRunScheduledImageAudit(env), UNGATED_STEP_MIN_INTERVAL_MS),
  ]
}

export default {
  // Cloudflare routes a queue message batch here based on which queue it
  // came from (wrangler.toml's [[queues.consumers]] entries), not by name
  // collision -- both consumers are declared, so we dispatch on the queue's
  // own name off the batch itself.
  async queue(batch: MessageBatch<unknown>, rawEnv: Env): Promise<void> {
    const env = guardEnvDatabases(rawEnv)
    if (rawEnv.DB_BACKEND && databaseBackendRefusal(rawEnv)) {
      console.error('[queue] the database settings are unusable; the batch is retried')
      // Every refusal uses up one of the queue's few retries, so the wait grows (to the 12-hour maximum). After a bad
      // setting is corrected, jobs still "queued" may need queuing again.
      const attempts = Math.max(1, ...batch.messages.map((message) => message.attempts || 1))
      batch.retryAll({ delaySeconds: Math.min(43200, 600 * 4 ** (attempts - 1)) })
      return
    }
    await loadPlanGrant(env)
    // Counted like a timed job (lib/requestMetrics.ts): an import writes more rows than a day of selling.
    if (batch.queue === 'business-os-import') {
      await runBackground(env, 'queue:import', () => handleImportQueue(batch as MessageBatch<{ jobId: string; kind: 'analyze' | 'apply' | 'bulk-delete' }>, env))
    } else if (batch.queue === 'business-os-import-dlq') {
      await handleImportDeadLetterQueue(batch as MessageBatch<{ jobId: string; kind: 'analyze' | 'apply' | 'bulk-delete' }>, env)
    } else if (batch.queue === 'business-os-media') {
      await handleMediaQueue(batch as MessageBatch<{ assetKey: string; kind: 'optimize-video' | 'optimize-image' }>, env)
    } else if (batch.queue === 'business-os-backup-assets') {
      // T10's delayed shift overview rides the backup queue (bound on both
      // plans, so no new queue has to exist before a deploy). Its messages
      // are taken out here; everything else goes to handleBackupQueue as
      // before, which reads nothing off the batch but `messages`. A message
      // is acknowledged whatever the outcome: the send row in D1 is the
      // record, and a retry is the drain's job, never a second delivery.
      const overviews = batch.messages.filter((message) => isShiftOverviewQueueMessage(message.body))
      for (const message of overviews) {
        try {
          const outcome = await deliverTelegramShiftOverview(env, (message.body as { key: string }).key)
          if (outcome === 'not-due') message.retry({ delaySeconds: 30 })
          else message.ack()
        } catch (error) {
          console.error('[telegram] overview queue delivery failed; the drain will pick it up', error)
          message.ack()
        }
      }
      // The shift report (0305) is its own send, taken out the same way: it is delivered here, in an invocation of its own, so
      // its ~40 reads never spend the 50 calls of the till's request that wrote the shift. Acknowledged whatever the outcome:
      // the row in D1 is the record, and the cron drain picks up what never got claimed.
      const reports = batch.messages.filter((message) => isShiftReportQueueMessage(message.body))
      for (const message of reports) {
        try { await deliverTelegramShiftReport(env, (message.body as { key: string }).key) } catch (error) {
          console.error('[telegram] shift report queue delivery failed; the cron drain will pick it up', error)
        }
        message.ack()
      }
      if (overviews.length + reports.length === batch.messages.length) return
      // Nothing of ours in the batch: the batch goes through untouched.
      const backupBatch = overviews.length || reports.length
        ? { queue: batch.queue, messages: batch.messages.filter((message) => !isShiftOverviewQueueMessage(message.body) && !isShiftReportQueueMessage(message.body)) } as unknown as MessageBatch<unknown>
        : batch
      await handleBackupQueue(backupBatch as MessageBatch<
        | { kind: 'backup-continue'; backupName: string; nextIndex: number }
        | { kind: 'drive-sync'; jobId: string }
        | { kind: 'drive-restore-stage'; jobId: string }
      >, env)
    }
  },
  async scheduled(controller: ScheduledController, rawEnv: Env, ctx: ExecutionContext): Promise<void> {
    const env = guardEnvDatabases(rawEnv)
    if (rawEnv.DB_BACKEND && databaseBackendRefusal(rawEnv)) {
      console.error('[scheduled] the database settings are unusable; nothing ran')
      return
    }
    ctx.waitUntil((async () => {
      // Restore maintenance: skip the whole tick. A scheduled backup taken
      // DURING a restore would snapshot the half-restored database as if it
      // were a good state; the sweeps behind it write too. The next tick runs
      // normally once maintenance clears.
      if (await getMaintenance(env)) return
      await loadPlanGrant(env)

      // ONE job per invocation (lib/cronRotation.ts). This handler used to run
      // about ten steps in a single invocation; a cron invocation has the same
      // CPU budget as a request (10 ms on Free) and a Worker killed for CPU
      // cannot be caught, so everything behind the step that ran out -- the
      // retention and pruning sweeps -- silently never ran. Now:
      //   - CRON_TELEGRAM fires every few minutes and only drains due
      //     Telegram shift overviews, so a scheduled summary is never waiting
      //     behind retention or a backup;
      //   - CRON_HEAVY runs the next CPU-heavy step (full backup, image audit)
      //     from its own hourly-or-slower trigger, so Paid keeps the
      //     CPU budget those need (up to the cpu_ms cap; a trigger under 1 hour
      //     gets only 30 seconds);
      //   - CRON_ROTATION (and any other expression, e.g. the old 6-hourly
      //     trigger during a rollout) runs the NEXT rotation step, chosen by a
      //     cursor saved in settings before the step starts.
      const label = (name: string, step: () => Promise<unknown>) => async () => {
        try {
          return await runBackground(env, `cron:${name}`, step)
        } catch (error) {
          console.error(`[scheduled] ${name} failed`, (error as Error)?.message || error)
          throw error
        }
      }
      // Where to send an alarm on the day the database does not answer. Before the heavy step, which may be cut off.
      if (controller?.cron === CRON_HEAVY) await refreshAlarmTarget(env)
      if (controller?.cron === CRON_ROTATION) await alarmForDailyLimit(env)
      // The visit that tries the daily line does nothing else (Free: 50 database calls a visit); a shift overview that is due waits for the next one, 5 minutes later.
      if (controller?.cron === CRON_TELEGRAM && await sendReadsLine(env, controller.scheduledTime ?? Date.now())) return
      if (controller?.cron === CRON_TELEGRAM) await alarmForMonth(env, controller.scheduledTime ?? Date.now())
      const visit = await dispatchCron(controller?.cron, controller?.scheduledTime ?? Date.now(), {
        // The backstop for a shift overview nothing else has sent (the request
        // path drains too, but only while someone is using the app).
        drainTelegram: label('telegram-shift-overview', () => drainDueTelegramShiftOverviews(env, Date.now(), { limit: 10, sweepStale: true })),
        heavySteps: () => cronHeavySteps(env, label),
        heavySelect: (steps, state, nowMs) => pickHeavyStepIndex(steps, state, nowMs, getPlanLimits(env).scheduledBackupAfterHourLocal, getPlanLimits(env).scheduledBackupMaxAttemptsPerDay, getPlanLimits(env).scheduledBackupCopyPollGapMinutes * 60 * 1000),
        rotationSteps: () => cronRotationSteps(env, label),
        storeFor: (key) => settingsRotationStore(env, key),
      })
      await alarmForCronVisit(env, visit)
    })())
  },
}
