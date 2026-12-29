// Operator endpoints of the database copy (lib/dbCopy.ts), guarded as the branch-cutover operator is: off (404) unless the
// Worker has the secret DATABASE_COPY_OPERATOR_TOKEN (32+ characters), and the caller presents the same value in the
// X-Database-Copy-Token header. No browser session is read; the acting user is named in the request and must hold
// backup_restore. Answers carry ids, table names, counts and fixed codes only.
//
//   begin   lock writing on the database in use, start the job, queue it. Refused while a shift is open (shift_open) or
//           anybody was seen lately (people_active), the acting user too, with the number and no name; no way to force it.
//           Refused without a word to search for (search_terms_missing), and while the database holds a table the copy
//           would leave behind (table_not_planned, with the names)
//   status  where the job is, read only: tables passed, minutes of this job's lock, and whether its comparison began late
//           enough after the lock for `unlock`; with no job to show while a move holds the lock, `unknown_job` names it
//   resume  queue an interrupted job again
//   verify  compare everything again
//   abort   on the OLD database: stop the job and lift the lock
//   unlock  on the NEW database, after the switch release: change the data epoch and lift the lock. Refused (verify_again)
//           unless the latest comparison started at least 16 minutes after `begin`

import { Hono } from 'hono'
import type { Env } from '../index'
import { getDb } from '../lib/db'
import { getPlanLimits } from '../lib/planTier'
import { audit } from '../lib/audit'
import type { SessionUser } from '../lib/auth'
import { hasPermission } from '../lib/permissions'
import { operatorTokenMatches, branchCutoverOperatorEnabled, parseOperatorBody } from '../lib/branchCutoverOperator'
import { invalidateCachesAfterMaintenance } from '../lib/cache'
import { rotateDataEpoch } from '../lib/dataEpoch'
import { DATABASE_MOVE_JOB_ID, MaintenanceAdmissionConflictError, beginDatabaseMove, endDatabaseMove, getMaintenance, type MaintenanceState } from '../lib/maintenance'
import {
  COPY_SETTLE_MS, CopyRefusal, abortCopyJob, copyEnds, copySummary, createCopyJob, holdsMove, leaveOldDatabase, markedLive, readCopyJob, resumeCopyJob, reverifyCopyJob, tablesLeftBehind, unmarkLive,
  type CopyDirection, type CopyJob,
} from '../lib/dbCopy'
import { COPY_JOB_TABLE } from '../lib/dbCopyCore'
import { createD1Driver } from '../lib/sql/d1Driver'

export const DATABASE_COPY_TOKEN_HEADER = 'x-database-copy-token'
const ACTIONS = ['begin', 'status', 'resume', 'verify', 'abort', 'unlock'] as const

type Outcome = { status: number; body: Record<string, unknown> }
const done = (job: CopyJob): Outcome => ({ status: 200, body: { ok: true, ...copySummary(job), tablesDone: job.at, tablesTotal: job.order.length } })

/**
 * A step that began before the lock may have written after an earlier comparison looked. A job verified by a version that
 * compared no figures has none: `verify` on the release that still reads the old database adds them.
 */
export function comparisonLateEnough(job: Pick<CopyJob, 'figures' | 'verifyStartedAt'>, held: { startedAt: string }): boolean {
  return !(!job.figures?.length || !((job.verifyStartedAt ?? 0) - Date.parse(held.startedAt) >= COPY_SETTLE_MS))
}

function statusOf(job: CopyJob, held: MaintenanceState | null): Outcome {
  const mine = held?.mode === 'database-move' && held.jobId === job.id ? held : null
  const minutes = mine ? Math.floor((Date.now() - Date.parse(mine.startedAt)) / 60000) : Number.NaN
  const late = !!mine && job.state === 'verified' && comparisonLateEnough(job, mine)
  return { status: 200, body: { ...done(job).body, comparisonLateEnough: late, ...(Number.isFinite(minutes) ? { lockMinutes: minutes } : {}) } }
}
const refused = (refusal: string, more: { count?: number; tables?: string[]; jobId?: string } = {}): Outcome => ({ status: 409, body: { ok: false, code: 'refused', refusal, ...more } })

async function actorOf(env: Env, id: unknown): Promise<SessionUser | null> {
  if (!Number.isSafeInteger(id) || (id as number) < 1) return null
  const actor = await getDb(env).prepare(`SELECT u.id,u.username,u.name,u.organization_id,u.role_id,u.permissions,u.is_active,r.code AS role_code,r.permissions AS role_permissions
    FROM users u LEFT JOIN roles r ON r.id=u.role_id WHERE u.id=@actor AND u.deleted_at IS NULL`).get<SessionUser>({ actor: id as number })
  return actor && actor.is_active === 1 && hasPermission(actor, 'backup_restore') ? actor : null
}

const directionOf = (value: unknown): CopyDirection => {
  if (value !== 'to-turso' && value !== 'to-d1') throw new CopyRefusal('direction')
  return value
}

/** The job as the database in use holds it: true there only on the database that was written to. */
const jobHere = async (env: Env, jobId: string) => (await readCopyJob(createD1Driver(env.DB), jobId))?.job ?? null

async function queueJob(env: Env, job: CopyJob): Promise<void> {
  if (!env.BACKUP_QUEUE) throw new CopyRefusal('queue_missing')
  await env.BACKUP_QUEUE.send({ kind: 'database-copy', jobId: job.id, direction: job.direction })
}

/** Added to the touch interval: a session is written as seen only once per interval (lib/auth.ts). */
const QUIET_SECONDS = 10 * 60

/** The short move starts only while the shop is closed and nobody is signed in and active. */
async function shopInUse(env: Env): Promise<Outcome | null> {
  const db = getDb(env)
  const open = await db.prepare('SELECT COUNT(*) AS n FROM shift_sessions WHERE closed_at IS NULL AND cancelled_at IS NULL').get<{ n: number }>()
  if (open?.n) return refused('shift_open', { count: open.n })
  const seen = await db.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM user_sessions
    WHERE revoked_at IS NULL AND expires_at > @now AND datetime(last_seen_at) >= datetime(@now, @window)`)
    .get<{ n: number }>({ now: new Date().toISOString(), window: `-${getPlanLimits(env).sessionTouchIntervalSeconds + QUIET_SECONDS} seconds` })
  return seen?.n ? refused('people_active', { count: seen.n }) : null
}

/** The job that holds writing on the database in use, if a move does: what `abort` takes. */
async function holder(env: Env): Promise<{ jobId?: string }> {
  const held = await getMaintenance(env)
  return held?.mode === 'database-move' ? { jobId: held.jobId } : {}
}

/** Gives the lock of a move that did not start back. When that fails the shop stays locked, and the answer says by which job. */
async function giveBack(env: Env, jobId: string): Promise<Outcome | null> {
  try {
    await endDatabaseMove(env, jobId)
    return null
  } catch {
    return refused('lock_left', { jobId })
  }
}

async function begin(env: Env, body: Record<string, unknown>): Promise<Outcome> {
  const direction = directionOf(body.direction)
  const actor = await actorOf(env, body.actorId)
  if (!actor) return refused('actor_not_permitted')
  const held = await getMaintenance(env)
  if (held) return held.mode === 'database-move' ? { status: 409, body: { ok: false, code: 'refused', refusal: 'move_already_started', jobId: held.jobId } } : refused('maintenance_active')
  if (!env.BACKUP_QUEUE) return refused('queue_missing')
  // Without one the rebuilt search indexes are compared by nothing.
  if (!Array.isArray(body.searchTerms) || !body.searchTerms.length) return refused('search_terms_missing')
  const ends = copyEnds(env, direction)
  const behind = await tablesLeftBehind(ends)
  if (behind.length) return refused('table_not_planned', { tables: behind })
  const busy = await shopInUse(env)
  if (busy) return busy
  const jobId = crypto.randomUUID()
  await beginDatabaseMove(env, { jobId, direction, startedBy: actor.username })
  let job: CopyJob
  try {
    // Looked at again under the lock: a shift can be opened, or a till come back, between the first look and the lock.
    const since = await shopInUse(env)
    if (since) return await giveBack(env, jobId) ?? since
    // Before the job exists, so the copy includes the row.
    await audit(env, actor.id, actor.username, 'database_move_begin', 'system', jobId, { direction })
    job = await createCopyJob(ends, { jobId, pageRows: body.pageRows, searchTerms: body.searchTerms })
    await queueJob(env, job)
  } catch (error) {
    const left = await giveBack(env, jobId)
    if (left) return left
    throw error
  }
  return done(job)
}

async function unlock(env: Env, jobId: string, body: Record<string, unknown>): Promise<Outcome> {
  const actor = await actorOf(env, body.actorId)
  if (!actor) return refused('actor_not_permitted')
  const job = await jobHere(env, jobId)
  if (!job) return refused('not_the_new_database')
  if (job.state !== 'verified') return refused('not_verified')
  const held = await getMaintenance(env)
  if (held?.mode !== 'database-move' || held.jobId !== jobId) return refused('not_locked')
  if (!comparisonLateEnough(job, held)) return refused('verify_again')
  // The cache marker moves before anything can be written: nothing cached from before the move is served afterwards.
  // It is also done before the old database is marked, so that a failure up to here leaves `abort` free.
  await rotateDataEpoch(env, { settle: true })
  // Refused unless the old database still holds this move's lock: otherwise sales made on it could be missing here.
  await leaveOldDatabase(env, job.direction, jobId)
  if (!await endDatabaseMove(env, jobId, COPY_JOB_TABLE)) return refused('not_locked')
  await invalidateCachesAfterMaintenance(env, 'database-move')
  await audit(env, actor.id, actor.username, 'database_move_unlock', 'system', jobId, { direction: job.direction })
  return { status: 200, body: { ok: true, jobId, unlocked: true } }
}

async function abort(env: Env, jobId: string, body: Record<string, unknown>): Promise<Outcome> {
  const actor = await actorOf(env, body.actorId)
  if (!actor) return refused('actor_not_permitted')
  // A database that holds the job is the new one; its lock is lifted by `unlock` alone.
  if (await jobHere(env, jobId)) return refused('not_the_old_database')
  const held = await getMaintenance(env)
  if (held?.mode !== 'database-move' || held.jobId !== jobId) return refused('not_locked')
  const old = createD1Driver(env.DB)
  let jobStopped = false
  // Asked before the job on the other database is touched.
  if (await markedLive(old, jobId)) {
    // `unlock` marked this database. Its mark is taken back only when the copy is read as still locked, with its job
    // stopped first so that no `unlock` can open it afterwards; a copy that cannot be read may be taking sales.
    try {
      const ends = copyEnds(env, held.direction)
      if (!await holdsMove(ends.target, jobId)) return refused('target_is_live')
      await abortCopyJob(ends, jobId)
      if (!await holdsMove(ends.target, jobId)) return refused('target_is_live')
    } catch {
      return refused('target_unreadable')
    }
    await unmarkLive(old, jobId)
    jobStopped = true
  } else {
    try {
      await abortCopyJob(copyEnds(env, held.direction), jobId)
      jobStopped = true
    } catch {
      // The other database may be unreachable, which is a reason to abort. A runner stops by itself once the lock is gone.
    }
  }
  // The only way left to fail: the mark `unlock` leaves here, so the copy is live and this database stays shut.
  if (!await endDatabaseMove(env, jobId)) return refused('target_is_live')
  await audit(env, actor.id, actor.username, 'database_move_abort', 'system', jobId, { direction: held.direction, jobStopped })
  return { status: 200, body: { ok: true, jobId, unlocked: true, jobStopped } }
}

async function act(env: Env, action: (typeof ACTIONS)[number], body: Record<string, unknown>): Promise<Outcome> {
  if (action === 'begin') return begin(env, body)
  const jobId = body.jobId
  if (typeof jobId !== 'string' || !DATABASE_MOVE_JOB_ID.test(jobId)) {
    const lock = action === 'status' ? await holder(env) : {}
    return lock.jobId ? refused('unknown_job', lock) : refused('bad_job_id')
  }
  if (action === 'unlock') return unlock(env, jobId, body)
  if (action === 'abort') return abort(env, jobId, body)
  // The lock names the direction, so the caller need not repeat it while the job holds it; `status` answers from it too.
  const held = action === 'status' || body.direction === undefined ? await getMaintenance(env) : null
  if (action === 'status') {
    const here = await jobHere(env, jobId)
    if (here) return statusOf(here, held)
    // A lock can be left with no job behind it (lock_left): asked about any other job, the answer names that one.
    const lock = await holder(env)
    if (lock.jobId && lock.jobId !== jobId) return refused('unknown_job', lock)
  }
  const ends = copyEnds(env, directionOf(body.direction === undefined && held?.mode === 'database-move' && held.jobId === jobId ? held.direction : body.direction))
  if (action === 'status') {
    const there = await readCopyJob(ends.target, jobId)
    return there ? statusOf(there.job, held) : refused('unknown_job', await holder(env))
  }
  const job = action === 'resume' ? await resumeCopyJob(ends, jobId) : await reverifyCopyJob(ends, jobId)
  await queueJob(env, job)
  return done(job)
}

const route = new Hono<{ Bindings: Env }>()

route.post('/:action', async (c) => {
  const action = c.req.param('action') as (typeof ACTIONS)[number]
  const respond = (status: number, body: Record<string, unknown>) => c.json(body, status as 200, { 'Cache-Control': 'no-store' })
  const configured = c.env.DATABASE_COPY_OPERATOR_TOKEN
  if (!branchCutoverOperatorEnabled(configured) || !ACTIONS.includes(action)) return respond(404, { ok: false, code: 'not_found' })
  if (!await operatorTokenMatches(configured, c.req.header(DATABASE_COPY_TOKEN_HEADER))) return respond(401, { ok: false, code: 'unauthorized' })
  const body = parseOperatorBody(await c.req.text())
  if (!body) return respond(400, { ok: false, code: 'bad_request' })
  try {
    const outcome = await act(c.env, action, body)
    return respond(outcome.status, outcome.body)
  } catch (error) {
    // Never the error itself: a database message can hold a row's values, and nothing here may reach the log or the answer with them.
    if (error instanceof CopyRefusal) return respond(409, { ok: false, code: 'refused', refusal: error.code })
    if (error instanceof MaintenanceAdmissionConflictError) return respond(409, { ok: false, code: 'refused', refusal: 'work_in_progress' })
    const code = typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : 'internal'
    console.error('[database-copy] operator action failed', action, code)
    return respond(500, { ok: false, code })
  }
})

export default route
