// Maintenance mode for the backup restore (Part-77 slice C).
//
// restoreCloudflareBackup is a streamed DELETE-then-reinsert over every
// backed-up table -- minutes long on real data, and NOT atomic (D1 batch
// limits make whole-restore atomicity impossible at this size; see the
// Part-77 finding). Without a gate, ordinary writes interleave with the
// half-restored database (a sale INSERTed after `DELETE FROM sales` but
// before products came back references rows that don't exist yet), and a
// crashed restore leaves half a database with NO marker that anything is
// wrong. The chosen design from the finding: a write-blocking maintenance
// flag + persisted restore state, import-lease spirit -- not fake atomicity.
//
// The flag lives in `system_flags` (migration 0089), NOT `settings`:
// settings is itself in BACKUP_TABLES, so the restore would delete the very
// flag guarding it. A restore leaves it alone, and a backup carries only the marks named in lib/backup.ts.
//
// Fail-open on a missing table: peers' local databases that haven't applied
// 0089 yet (and any environment mid-rollout) must not have every write 500.
// A missing table means "maintenance cannot be on", which is true there.

import type { Env } from '../index'
import { countRawRows, executeRawStockTransaction, executeRawRestoreStockTransaction, type RestoreStockAuthority } from './stockTransaction'

export const MAINTENANCE_FLAG_KEY = 'maintenance'

export class MaintenanceAdmissionConflictError extends Error {
  constructor() {
    super('A restore is already in progress, or an import or bulk delete is active. Inspect jobs and maintenance before retrying.')
    this.name = 'MaintenanceAdmissionConflictError'
  }
}

export interface RestoreMaintenanceState {
  mode: 'restore'
  token: string
  backupKey: string
  startedAt: string
  startedBy: string
  // Progress -- updated as the restore streams; after a crash this shows
  // exactly where it died. 'saving' (a backup of the present data is being made) promises that no row has been touched yet.
  phase: 'saving' | 'deleting' | 'inserting' | 'assets' | 'failed'
  table?: string
  rowsDone?: number
  error?: string
  /** The backup of the data this restore replaced, named from the first delete on: when it stops, that set is the way back. */
  presentBackup?: string
  updatedAt: string
  // Read-time observation only; not persisted in the lease or used as owner.
  revision?: string
}

export interface BranchCutoverMaintenanceState {
  mode: 'branch-cutover'
  operationId: string
  token: string
  actorId: number
  organizationId: string
  controlIncarnation: string
  beginRequestId: string
  intentDigest: string
  revision?: string
}

/** The database is being copied to or from Turso (lib/dbCopy.ts). The row is copied with the data, so the new database starts locked. */
export interface DatabaseMoveMaintenanceState {
  mode: 'database-move'
  token: string
  jobId: string
  direction: 'to-turso' | 'to-d1'
  startedAt: string
  startedBy: string
  revision?: string
}

export interface InvalidMaintenanceState {
  mode: 'unknown' | 'corrupt'
  token: ''
  phase: 'failed'
  error: string
  revision?: string
}

export type MaintenanceState = RestoreMaintenanceState | BranchCutoverMaintenanceState | DatabaseMoveMaintenanceState | InvalidMaintenanceState

export const DATABASE_MOVE_JOB_ID = /^[A-Za-z0-9_-]{8,64}$/

/** What a write is told while the database is being moved; the app shows the Khmer text for this code. */
export const DATABASE_MOVE_REFUSAL = {
  code: 'database_move_in_progress',
  error: 'Database is moving. Try again in a few minutes.',
} as const

function storedMode(raw: unknown): unknown {
  if (typeof raw !== 'string') return undefined
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value.mode : undefined
  } catch { return undefined }
}

async function stateRevision(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function parseState(raw: unknown): MaintenanceState | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    if (value.mode === 'branch-cutover') {
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      if (![value.operationId, value.token, value.controlIncarnation].every(item => typeof item === 'string' && uuid.test(item))
        || !Number.isSafeInteger(value.actorId) || value.actorId <= 0
        || typeof value.organizationId !== 'string' || !value.organizationId || value.organizationId !== value.organizationId.trim()
        || new TextEncoder().encode(value.organizationId).length > 128
        || typeof value.beginRequestId !== 'string' || !/^[A-Za-z0-9_-]{8,120}$/.test(value.beginRequestId)
        || typeof value.intentDigest !== 'string' || !/^[0-9a-f]{64}$/.test(value.intentDigest)) return null
      return { mode: 'branch-cutover', operationId: value.operationId, token: value.token, actorId: value.actorId,
        organizationId: value.organizationId, controlIncarnation: value.controlIncarnation,
        beginRequestId: value.beginRequestId, intentDigest: value.intentDigest }
    }
    if (value.mode === 'database-move') {
      if (typeof value.token !== 'string' || !value.token || typeof value.jobId !== 'string' || !DATABASE_MOVE_JOB_ID.test(value.jobId)
        || (value.direction !== 'to-turso' && value.direction !== 'to-d1')
        || typeof value.startedAt !== 'string' || typeof value.startedBy !== 'string') return null
      return { mode: 'database-move', token: value.token, jobId: value.jobId, direction: value.direction, startedAt: value.startedAt, startedBy: value.startedBy }
    }
    if (value.mode !== 'restore') return null
    for (const field of ['token', 'backupKey', 'startedAt', 'startedBy', 'updatedAt']) {
      if (typeof value[field] !== 'string' || !value[field].trim()) return null
    }
    if (!Number.isFinite(Date.parse(value.startedAt)) || !Number.isFinite(Date.parse(value.updatedAt))) return null
    if (!['saving', 'deleting', 'inserting', 'assets', 'failed'].includes(value.phase)) return null
    if (value.table !== undefined && typeof value.table !== 'string') return null
    if (value.error !== undefined && typeof value.error !== 'string') return null
    if (value.presentBackup !== undefined && typeof value.presentBackup !== 'string') return null
    if (value.rowsDone !== undefined && (typeof value.rowsDone !== 'number' || !Number.isFinite(value.rowsDone) || value.rowsDone < 0)) return null
    // Construct only validated fields; do not reflect unknown stored properties
    // (including a forged read-time revision) into the API or audit records.
    return { mode: 'restore', token: value.token, backupKey: value.backupKey,
      startedAt: value.startedAt, startedBy: value.startedBy, updatedAt: value.updatedAt,
      phase: value.phase, ...(value.table !== undefined ? { table: value.table } : {}),
      ...(value.error !== undefined ? { error: value.error } : {}),
      ...(value.presentBackup !== undefined ? { presentBackup: value.presentBackup } : {}),
      ...(value.rowsDone !== undefined ? { rowsDone: value.rowsDone } : {}) }
  } catch {
    return null
  }
}

export async function getMaintenance(env: Env): Promise<MaintenanceState | null> {
  try {
    const hook = (globalThis as unknown as Record<symbol, { rawD1Start?(statements: number): void } | undefined>)[Symbol.for('business-os.request-metrics.v1')]
    hook?.rawD1Start?.(1)
    const row = await env.DB.prepare('SELECT value FROM system_flags WHERE key = ?')
      .bind(MAINTENANCE_FLAG_KEY).first<{ value: string }>()
    if (!row) return null
    const mode = storedMode(row.value)
    const state: MaintenanceState = parseState(row.value) || (mode === 'restore' ? {
      mode: 'restore', token: '', backupKey: '', startedAt: '', startedBy: '',
      phase: 'failed', updatedAt: '', error: 'Maintenance state is corrupt. An administrator must inspect and explicitly clear it.',
    } : {
      mode: typeof mode === 'string' && mode !== 'branch-cutover' ? 'unknown' : 'corrupt', token: '',
      phase: 'failed', error: 'Maintenance ownership cannot be verified. Restore controls cannot clear this hold.',
    })
    return { ...state, revision: await stateRevision(row.value) }
  } catch (error) {
    // Only the legacy missing-table case is compatible absence. An unavailable
    // database must not silently admit writes during a potentially held lease.
    if (/\bno such table:\s*(?:main\.)?system_flags(?:\s*:\s*SQLITE_ERROR)?\s*$/i.test(error instanceof Error ? error.message : String(error))) return null
    throw error
  }
}

/** A running restore records its progress at least every RESTORE_BEAT_MS (lib/backup.ts); one silent this long has stopped. As long as the page waits for its answer. */
export const RESTORE_SILENT_MS = 10 * 60 * 1000

/**
 * A restore the platform stopped (call limit, processor time, a caller that went away) never writes 'failed', so its age decides:
 * only a stopped hold may be cleared or replaced. A last sign that far in the FUTURE is a wrong clock, not a running restore.
 * An error is written only when the run is over; over 'saving' it means that no row was touched and only the release failed.
 */
export function restoreHoldStopped(state: MaintenanceState | null, nowMs: number = Date.now()): boolean {
  if (state?.mode !== 'restore') return false
  return state.phase === 'failed' || state.error !== undefined || Math.abs(nowMs - Date.parse(state.updatedAt)) >= RESTORE_SILENT_MS
}

/** Whether the stopped restore behind this hold had begun to change rows: then only a finished restore makes the shop whole again. */
export const isHalfRestored = (stopped: RestoreMaintenanceState | undefined): boolean => stopped !== undefined && stopped.phase !== 'saving'

// Begins maintenance; refuses if another restore already holds it. `replaceStopped` is a stopped hold the caller has seen: it is
// exchanged for the new one in a single write, so the half-restored database never takes a write in between, and a run that is
// still alive after all loses its permit at its next batch. Returns the state with the holder token the caller uses for updates/end.
export async function beginMaintenance(env: Env, input: { backupKey: string; startedBy: string; replaceStopped?: RestoreMaintenanceState }): Promise<RestoreMaintenanceState> {
  const state: RestoreMaintenanceState = {
    mode: 'restore',
    token: crypto.randomUUID(),
    backupKey: input.backupKey,
    startedAt: new Date().toISOString(),
    startedBy: input.startedBy,
    phase: isHalfRestored(input.replaceStopped) ? 'deleting' : 'saving',
    // What a half-restored shop holds is saved by nobody: the last real data is still the set the stopped run made first.
    ...(isHalfRestored(input.replaceStopped) && input.replaceStopped?.presentBackup ? { presentBackup: input.replaceStopped.presentBackup } : {}),
    updatedAt: new Date().toISOString(),
  }
  await admitHold(env, state, input.replaceStopped)
  return state
}

/** The same admission for every hold that must not start over an open import or bulk delete. */
async function admitHold(env: Env, state: RestoreMaintenanceState | DatabaseMoveMaintenanceState, replaceStopped?: RestoreMaintenanceState): Promise<void> {
  if (!parseState(JSON.stringify(state))) throw new MaintenanceAdmissionConflictError()
  // Admission is decided by this one main-D1 write transaction, not by the
  // route's earlier advisory COUNT. A queued import/bulk job or an unexpired
  // import lease must win over restore even when its status is stale/failed.
  // Conversely, once this INSERT wins, every fenced business batch refuses.
  const held = replaceStopped ? await restoreStockAuthority(env, replaceStopped.token, replaceStopped.backupKey) : null
  if (held && (!restoreHoldStopped(replaceStopped!) || await stateRevision(held.snapshot) !== replaceStopped!.revision)) throw new MaintenanceAdmissionConflictError()
  // The exchange does not ask for open jobs: under a hold none can start, so any it finds were put back by the stopped restore itself.
  const [sql, values] = held
    ? ['UPDATE system_flags SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ? AND value = ?', [JSON.stringify(state), MAINTENANCE_FLAG_KEY, held.snapshot]] as const
    : [`INSERT INTO system_flags (key, value, updated_at)
    SELECT ?, ?, CURRENT_TIMESTAMP
    WHERE NOT EXISTS (
      SELECT 1 FROM import_jobs
      WHERE status IN ('pending','queued','running','analyzing','approved','applying','cancelling')
         OR julianday(lease_expires_at) > julianday('now')
    )
    AND NOT EXISTS (
      SELECT 1 FROM bulk_delete_jobs WHERE status IN ('pending','processing')
    )
    ON CONFLICT(key) DO NOTHING`, [MAINTENANCE_FLAG_KEY, JSON.stringify(state)]] as const
  const statement = env.DB.prepare(sql).bind(...values)
  let result: D1Result
  try { [result] = held ? await executeRawRestoreStockTransaction(env.DB, [statement], held) : await executeRawStockTransaction(env.DB, [statement]) } catch (error) {
    if (error instanceof Error && ('code' in error && error.code === 'stock_schema_unavailable')) throw new MaintenanceAdmissionConflictError()
    throw error
  }
  if (!(Number(result.meta.changes ?? 0) > 0)) throw new MaintenanceAdmissionConflictError()
}

export async function beginDatabaseMove(env: Env, input: { jobId: string; direction: 'to-turso' | 'to-d1'; startedBy: string }): Promise<DatabaseMoveMaintenanceState> {
  const state: DatabaseMoveMaintenanceState = { mode: 'database-move', token: crypto.randomUUID(), ...input, startedAt: new Date().toISOString() }
  await admitHold(env, state)
  return state
}

/**
 * Lifts the move's hold on the database env.DB is now, and only the hold of this job, and never once its copy went live.
 * With `verifiedJobTable` (the new database), only while its copy job still reads verified: an `abort` stops the job first.
 */
export async function endDatabaseMove(env: Env, jobId: string, verifiedJobTable?: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT value FROM system_flags WHERE key = ?')
    .bind(MAINTENANCE_FLAG_KEY).first<{ value: string }>()
  const state = parseState(row?.value)
  if (!row || state?.mode !== 'database-move' || state.jobId !== jobId) return false
  const stillVerified = verifiedJobTable
    ? ` AND EXISTS (SELECT 1 FROM ${verifiedJobTable} WHERE id = ? AND CASE WHEN json_valid(data) THEN json_extract(data, '$.state') END = 'verified')`
    : ''
  const result = await env.DB.prepare(`DELETE FROM system_flags WHERE key = ? AND value = ? AND NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'database_move_live' AND value = ?)${stillVerified}`)
    .bind(MAINTENANCE_FLAG_KEY, row.value, jobId, ...(verifiedJobTable ? [jobId] : [])).run()
  countRawRows(result)
  return Number(result.meta.changes ?? 0) > 0
}

export async function updateMaintenance(env: Env, token: string, patch: Partial<Pick<RestoreMaintenanceState, 'phase' | 'table' | 'rowsDone' | 'error' | 'presentBackup'>>): Promise<void> {
  if (!token.trim()) return
  const hook = (globalThis as unknown as Record<symbol, { rawD1Start?(count: number): void } | undefined>)[Symbol.for('business-os.request-metrics.v1')]
  hook?.rawD1Start?.(1)
  const row = await env.DB.prepare('SELECT value FROM system_flags WHERE key = ?')
    .bind(MAINTENANCE_FLAG_KEY).first<{ value: string }>()
  if (!row) return
  const state = parseState(row.value)
  if (state?.mode !== 'restore' || state.token !== token) return
  // The exact validated snapshot is the CAS fence: malformed state is never
  // repaired by an old progress callback, and UPDATE cannot resurrect a clear.
  const statement = env.DB.prepare(`UPDATE system_flags SET value = json_patch(value, ?), updated_at = CURRENT_TIMESTAMP
    WHERE key = ? AND value = ?`)
    .bind(JSON.stringify({ phase: patch.phase, table: patch.table, rowsDone: patch.rowsDone,
      error: patch.error, presentBackup: patch.presentBackup, updatedAt: new Date().toISOString() }), MAINTENANCE_FLAG_KEY, row.value)
  await executeRawRestoreStockTransaction(env.DB, [statement], { token, backupKey: state.backupKey, snapshot: row.value })
}

// Ends maintenance. Token-guarded so only the restore that began it (or a
// force clear, which passes force: true) removes it -- a concurrent begin
// attempt can never clear someone else's hold.
export async function endMaintenance(env: Env, token: string | null, options: { force?: boolean; expectedRevision?: string } = {}): Promise<boolean> {
  try {
    const hook = (globalThis as unknown as Record<symbol, { rawD1Start?(count: number): void } | undefined>)[Symbol.for('business-os.request-metrics.v1')]
    hook?.rawD1Start?.(1)
    const row = await env.DB.prepare('SELECT value FROM system_flags WHERE key = ?')
      .bind(MAINTENANCE_FLAG_KEY).first<{ value: string }>()
    if (!row) return true
    if (storedMode(row.value) !== 'restore') return false
    if (options.expectedRevision !== undefined && await stateRevision(row.value) !== options.expectedRevision) return false
    if (!options.force && (!token || parseState(row.value)?.token !== token)) return false
    // Even force clear is scoped to the exact observed row. A newer holder or
    // concurrent progress change requires a fresh operator decision/retry.
    hook?.rawD1Start?.(1)
    const result = await env.DB.prepare('DELETE FROM system_flags WHERE key = ? AND value = ?')
      .bind(MAINTENANCE_FLAG_KEY, row.value).run()
    countRawRows(result)
    return Number(result.meta.changes ?? 0) > 0
  } catch {
    return false
  }
}

export async function restoreStockAuthority(env: Env, token: string, backupKey: string): Promise<RestoreStockAuthority> {
  const hook = (globalThis as unknown as Record<symbol, { rawD1Start?(count: number): void } | undefined>)[Symbol.for('business-os.request-metrics.v1')]
  hook?.rawD1Start?.(1)
  const row = await env.DB.prepare('SELECT value FROM system_flags WHERE key = ?').bind(MAINTENANCE_FLAG_KEY).first<{ value: string }>()
  const state = parseState(row?.value)
  if (!row || state?.mode !== 'restore' || !token.trim() || state.token !== token || state.backupKey !== backupKey) throw new MaintenanceAdmissionConflictError()
  return { token, backupKey, snapshot: row.value }
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export function isMaintenanceGatedRequest(method: string, path: string, mode: MaintenanceState['mode'] = 'restore'): boolean {
  if (!WRITE_METHODS.has(method.toUpperCase())) return false
  if (!path.startsWith('/api/')) return false
  if (path === '/api/auth' || path.startsWith('/api/auth/')) return false
  // A kill switch must be reachable while writes are held; the route itself refuses to turn anything ON during maintenance.
  if (path === '/api/runtime/read-switches') return false
  if (mode === 'restore' && (path === '/api/backups' || path.startsWith('/api/backups/'))) return false
  return true
}

/**
 * The branch-cutover operator endpoints (routes/branchCutoverOperator.ts). During a branch-cutover run the fence lets exactly
 * these paths through; each one still demands the operator token, and every other write stays refused.
 */
export function isBranchCutoverOperatorPath(path: string): boolean {
  return /^\/api\/internal\/branch-cutover\/(?:inspect|begin|resume|status|abort|finalize)$/.test(path)
}

/** The database copy operator endpoints (routes/dbCopyOperator.ts): let through only a database-move hold, each still demanding its token. */
export function isDatabaseCopyOperatorPath(path: string): boolean {
  return /^\/api\/internal\/database-copy\/(?:begin|status|resume|verify|abort|unlock)$/.test(path)
}

export function maintenanceStatus(state: MaintenanceState | null): Record<string, unknown> | null {
  if (!state) return null
  if (state.mode === 'branch-cutover') return { mode: state.mode, operationId: state.operationId, revision: state.revision }
  if (state.mode === 'database-move') return { mode: state.mode, jobId: state.jobId, direction: state.direction, revision: state.revision }
  if (state.mode !== 'restore') return { mode: state.mode, phase: state.phase, error: state.error, revision: state.revision }
  const { token, ...status } = state
  void token
  return { ...status, stopped: restoreHoldStopped(state) } // decided by the server's clock, never by the reader's
}
