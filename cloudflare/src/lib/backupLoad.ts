// Loads a backup the app made into an empty Turso database. This Worker runs only in Miniflare on a runner, started by
// ops/scripts/ops-backup-load.mjs: env.DB is a throw-away local D1 with every migration, env.ASSETS a local bucket that
// holds the one file, and the Turso settings name the new database. No route imports this file.
//
// Nothing is written twice: the file is read and put into the local D1 by the app's own restore, and the local D1 goes to
// Turso by the app's own database copy. Answers hold table names, counts and fixed codes; nothing here logs a row.

import type { Env } from '../index'
import { batchIsFull, examineSetForLoad, restoreCloudflareBackup, RestoreRefusedError, CLOUDFLARE_BACKUP_PREFIX } from './backup'
import { beginMaintenance, endDatabaseMove, endMaintenance, updateMaintenance, type DatabaseMoveMaintenanceState } from './maintenance'
import { executeRawStockTransaction } from './stockTransaction'
import { COPY_REQUEST_MS, CopyRefusal, copyEnds, copySummary, createCopyJob, isEmptyDatabase, readCopyJob, runCopyStep } from './dbCopy'
import { COPY_JOB_TABLE } from './dbCopyCore'
import { rotateDataEpoch } from './dataEpoch'
import { guardEnvDatabases } from './db'
import { SqlError } from './sql/errors'
import './sql/selectBackend'

// A Worker's entry may export handlers only: nothing else is exported from here, or workerd does not start.
const LOAD_KEY = `${CLOUDFLARE_BACKUP_PREFIX}load.json`

// What a database fresh from the migrations holds that the tables of a backup do not, put right after the restore:
//  - the organisation and its group, which the accounts name by id: they take the file's id (the tool stops on two);
//  - three marks in system_flags, which a new database has as if it had never held anything. The file's own `marks` part is
//    written over them; these lines decide for a file without it. The points checkpoint is then taken from the
//    file's own audit row (0251). The other two go to their safe side: without the revert mark a removal is judged by
//    times alone (0250), and every old $0 cost is asked about again (0273).
const AFTER_LOAD_SQL = [
  `UPDATE organizations SET id = (SELECT MAX(organization_id) FROM users)
   WHERE (SELECT COUNT(*) FROM organizations) = 1 AND EXISTS (SELECT 1 FROM users WHERE organization_id IS NOT NULL)`,
  `UPDATE organization_groups SET id = (SELECT MAX(organization_group_id) FROM users)
   WHERE (SELECT COUNT(*) FROM organization_groups) = 1 AND EXISTS (SELECT 1 FROM users WHERE organization_group_id IS NOT NULL)`,
  'UPDATE organization_groups SET organization_id = (SELECT id FROM organizations) WHERE (SELECT COUNT(*) FROM organizations) = 1',
  `UPDATE system_flags SET value = COALESCE((SELECT new_value FROM audit_logs WHERE table_name = 'system_flags' AND record_id = 'loyalty_points_reset'
     AND json_valid(new_value) ORDER BY id DESC LIMIT 1), value) WHERE key = 'loyalty_points_reset'`,
  "DELETE FROM system_flags WHERE key = 'multilot_revert_watermark'",
  "UPDATE system_flags SET value = CAST((SELECT COALESCE(MAX(id), 0) FROM products) AS TEXT) WHERE key = 'cost_zero_watermark'",
]

/** The file into the local database, and the rows each table of the file then has there. */
async function load(env: Env): Promise<Record<string, unknown>> {
  const read = await examineSetForLoad(env, LOAD_KEY)
  if (read.refusal) throw read.refusal
  if (read.organizations.length > 1 || read.organizationGroups.length > 1) throw new CopyRefusal('organization_ids_differ')
  const hold = await beginMaintenance(env, { backupKey: LOAD_KEY, startedBy: 'ops:backup-load' })
  await restoreCloudflareBackup(env, LOAD_KEY, (progress) => updateMaintenance(env, hold.token, progress), hold.token, 'leave', true)
  if (!await endMaintenance(env, hold.token)) throw new CopyRefusal('lock_left')
  // Counted before the lines below, which change no count of a restored table.
  const local: Record<string, number> = {}
  for (const table of read.restored) local[table] = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first<{ n: number }>())!.n
  const write = env.DB.prepare('INSERT INTO system_flags (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP')
  await env.DB.batch(AFTER_LOAD_SQL.map((sql) => env.DB.prepare(sql)))
  // The file's marks, over what the lines above and the triggers of the restored sales wrote, in batches of the restore's size.
  let batch: D1PreparedStatement[] = []
  for (const mark of Object.entries(read.marks ?? {})) {
    batch.push(write.bind(...mark))
    if (batchIsFull(batch.length, 0)) { await env.DB.batch(batch); batch = [] }
  }
  if (batch.length) await env.DB.batch(batch)
  return { ...read, marks: undefined, refusal: undefined, local }
}

/** The bucket the app's restore reads from: the one file, held by the runner and asked for again at each reading. */
function fileBucket(file: Fetcher): R2Bucket {
  const get = async (key: string) => {
    if (key !== LOAD_KEY) return null
    const response = await file.fetch('http://file.local/')
    return { key, etag: 'file', version: 'file', size: Number(response.headers.get('x-size')), body: response.body, customMetadata: {} }
  }
  return { get, head: get } as unknown as R2Bucket
}

/** The lock the copy asks of the database it reads. Not beginDatabaseMove: an import left open in the file must not stop a load. */
async function lockLocal(env: Env, jobId: string): Promise<void> {
  const state: DatabaseMoveMaintenanceState = { mode: 'database-move', token: crypto.randomUUID(), jobId, direction: 'to-turso', startedBy: 'ops:backup-load', startedAt: new Date().toISOString() }
  // Nothing on a second call for the same job: a create is asked again after a lost answer.
  await executeRawStockTransaction(env.DB, [env.DB.prepare("INSERT INTO system_flags (key, value, updated_at) VALUES ('maintenance', ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO NOTHING").bind(JSON.stringify(state))])
}

/** The app's own two steps of `unlock`, on the new database: a new data epoch, then the lock of this verified job. */
async function lift(env: Env, jobId: string): Promise<void> {
  const turso = guardEnvDatabases({ ...env, DB_BACKEND: 'libsql' }) as Env
  await rotateDataEpoch(turso)
  if (await endDatabaseMove(turso, jobId, COPY_JOB_TABLE)) return
  // No lock row is left when an earlier ask lifted it and its answer was lost.
  if (await turso.DB.prepare("SELECT 1 FROM system_flags WHERE key = 'maintenance'").first()) throw new CopyRefusal('not_locked')
}

const codeOf = (error: unknown): string => (error instanceof CopyRefusal || error instanceof RestoreRefusedError || error instanceof SqlError ? error.code : 'internal')
const failure = (error: unknown) => ({ error: codeOf(error), detail: error instanceof Error ? error.message : String(error) })

interface Ask { action: string; jobId?: string; searchTerms?: string[]; pageRows?: number; budget?: number }

export default {
  /** Read by test-backup-load-steps-pure.cjs. */
  afterLoadSql: AFTER_LOAD_SQL,
  async fetch(request: Request, bindings: Env & { FILE: Fetcher }): Promise<Response> {
    const env: Env = { ...bindings, ASSETS: fileBucket(bindings.FILE) }
    const ask = await request.json<Ask>()
    try {
      if (ask.action === 'load') return Response.json(await load(env))
      if (ask.action === 'read') {
        const { refusal, ...read } = await examineSetForLoad(env, LOAD_KEY)
        // How many marks, and the names of all but the one per sale: their values stay in this Worker.
        const names = read.marks && Object.keys(read.marks)
        const marks = names && { count: names.length, names: names.filter((name) => !name.startsWith('loyalty_sale_earning:')).sort() }
        return Response.json({ ...read, marks, refusal: refusal ? failure(refusal) : null })
      }
      const ends = copyEnds(env, 'to-turso', undefined, COPY_REQUEST_MS)
      if (ask.action === 'target') return Response.json({ empty: await isEmptyDatabase(ends.target) })
      const jobId = ask.jobId!
      if (ask.action === 'create') {
        await lockLocal(env, jobId)
        await createCopyJob(ends, { jobId, pageRows: ask.pageRows, searchTerms: ask.searchTerms })
        return Response.json({})
      }
      if (ask.action === 'step') return Response.json({ outcome: await runCopyStep(ends, jobId, ask.budget!) })
      if (ask.action === 'job') return Response.json(copySummary((await readCopyJob(ends.target, jobId))!.job))
      if (ask.action === 'lift') {
        await lift(env, jobId)
        return Response.json({})
      }
      return Response.json({ error: 'action' }, { status: 400 })
    } catch (error) {
      return Response.json(failure(error), { status: 500 })
    }
  },
}
