// The database copy tool: D1 to Turso, and Turso back to a fresh D1. The only caller of the libSQL loader.
//
// All progress lives in one row of `_copy_job` in the database being written, so the old database is not changed by a
// running job. Every write is one batch that first checks the row's sequence number: two runners, or a write whose answer
// was lost, can never load the same rows twice. The values of each source row are read twice: once to copy them and once to
// prove the source did not change; the target is read once against the same fingerprint. The source is also asked each row's
// size before the copy, and the target before the check, to bound the answers. Last, each database works out its own
// figures (lib/dbFigures.ts), which reads every row once more on each side without the statements used above.
//
// Rows carry passwords, keys and customer data. A failure records only the phase, table, page number and a fixed code, and
// nothing here logs a value, a statement, a database message, the address or the token.

import type { SqlDriver, Stmt, StmtResult } from './sql/driver'
import { toSqlValue } from './sql/driver'
import { SqlError } from './sql/errors'
import { createD1Driver } from './sql/d1Driver'
import { createLibsqlDriver, createLibsqlLoader } from './sql/libsqlDriver'
import { readDatabaseBackend, type BackendEnv } from './sql/selectBackend'
import { getPlanLimits } from './planTier'
import { guardD1, previousD1 } from './db'
import {
  COPY_JOB_TABLE, COPY_PAGE_BYTES, COPY_PAGE_ROWS, COPY_PAGE_ROWS_MAX, CopyRefusal, EMPTY_HASH, NOT_COPIED_ROWS,
  MOVE_LIVE_KEY, chainHash, chunkRows, classOfTable,collapseSql, insertStmt, loadOrder, fitPage, pageRows, pageSql, planSchema, quoteIdent, ridColumnFor, sizeSql, tablesNotPlanned,
  type MasterRow, type PageRow,type SchemaPlan, type TableClass,
} from './dbCopyCore'
import { SHOP_FIGURES, compareShopFigure, compareTablePart, countLeftOut } from './dbFigures'

export { CopyRefusal }

export type CopyDirection = 'to-turso' | 'to-d1'

export interface CopyEnv extends BackendEnv {
  DB?: D1Database
  IMPORT_DB?: D1Database
  /** A fresh, empty D1 database bound only for the way back from Turso. */
  DB_COPY_TARGET?: D1Database
}

export interface CopyEnds {
  direction: CopyDirection
  source: SqlDriver
  target: SqlDriver
}

export interface TableProgress {
  cls: TableClass
  virtual: boolean
  columns?: string[]
  rid?: string
  limit?: number
  cursor: string | null
  rows: number
  pages: number
  /** Source rows the copy and the row check have read from the table, as the source database counts them. */
  rowsRead: number
  hash: string
  shapeAt?: number
  shapeDone?: boolean
  check?: { cursor: string | null; rows: number; targetRows: number; source: string; target: string }
  verified?: boolean
}

export interface SearchCheck { table: string; term: number; source: number; target: number; same: boolean }
export interface CopyFailure { phase: string; table: string | null; page: number; code: string }
/** A copied table or a shop figure: never more than whether the two agree, and a table's row count. */
export interface FigureCheck { name: string; rows?: number; same: boolean }

export interface CopyJob {
  id: string
  direction: CopyDirection
  state: 'running' | 'verified' | 'failed' | 'aborted'
  phase: 'schema' | 'rows' | 'finish' | 'verify' | 'done'
  pageRows: number
  searchTerms: string[]
  order: string[]
  tables: Record<string, TableProgress>
  at: number
  step: number
  warnings: string[]
  search: SearchCheck[]
  /** Absent on a job written before the figures were added. */
  figures?: FigureCheck[]
  /** Rows of each table of NOT_COPIED_ROWS that the copy left on the old database. */
  rowsLeftOut?: Record<string, number>
  /** The table whose figures are under way, when it takes more than one part. */
  figurePart?: { after: string; rows: number; same: boolean }
  failure: CopyFailure | null
  /** When the job was last written, epoch ms: a slow job moves, a dead one does not. */
  progressAt?: number
  /** When the latest comparison started, epoch ms. */
  verifyStartedAt?: number
}

/**
 * A cron or queue invocation lives at most 15 minutes, and one that began before the lock may write to the old database
 * until it ends. Only a comparison started this long after the lock is sure to see such a write.
 */
export const COPY_SETTLE_MS = 16 * 60_000

export type CopyOutcome = 'more' | 'verified' | 'failed' | 'aborted' | 'stale' | 'gone'

const stmt = (sql: string, args: unknown[] = []): Stmt => ({ sql, args: args.map(toSqlValue) })

const INTERNAL_TABLE = /^(?:sqlite_|_cf_|_litestream|libsql_)/i
const MASTER_SQL = 'SELECT type, name, tbl_name, sql FROM sqlite_master'
/** Worth another try later: the cursor has not moved past anything that was not committed. */
/** One index of the largest table took 21 seconds on a real Turso, and a check of every reference reads the whole database. */
export const COPY_REQUEST_MS = 5 * 60_000
/** A queue message may run for 15 minutes: after four nothing new begins, and what has begun may take its five. */
const COPY_STEP_MS = 4 * 60_000

const TRANSIENT = new Set(['busy', 'network', 'outcome_unknown', 'overloaded'])

/** One index of the largest table took 21 seconds on a real Turso, and a check of every reference reads the whole database. */
export const COPY_REQUEST_MS = 5 * 60_000
/** A queue message may run for 15 minutes. After four no new step begins; one that has begun makes up to four trips, and one cut off is delivered again. */
const COPY_STEP_MS = 4 * 60_000

/** The copy and the source disagree: only a new, empty target can answer that. */
const VERDICTS = new Set(['source_changed', 'target_differs', 'schema_differs', 'foreign_key_differs', 'search_differs', 'sequence_differs', 'figures_differ'])
const MAX_SEARCH_TERMS = 10
const MAX_SEARCH_TERM = 64
const SEARCH_LIMIT = 1000

/** D1 always enforces foreign keys; this puts the check at the end of each batch. */
function deferredForeignKeys(driver: SqlDriver): SqlDriver {
  return {
    kind: driver.kind,
    independent: (stmts, options) => driver.independent(stmts, options),
    atomic: async (stmts, options) => (await driver.atomic([stmt('PRAGMA defer_foreign_keys = ON'), ...stmts], options)).slice(1),
  }
}

/**
 * The two databases of one direction. The Turso address and key are read straight from the secrets the backend switch uses
 * (lib/sql/selectBackend.ts checks their shape); a missing or malformed one refuses without saying anything about it.
 * IMPORT_DB is never a side: it stays on D1. `timeoutMs`: how long one Turso request may take; without it the app's ten seconds.
 */
export function copyEnds(env: CopyEnv, direction: CopyDirection, fetcher: typeof fetch = (input, init) => fetch(input, init), timeoutMs?: number): CopyEnds {
  const turso = readDatabaseBackend({ DB_BACKEND: 'libsql', TURSO_DB_URL: env.TURSO_DB_URL, TURSO_AUTH_TOKEN: env.TURSO_AUTH_TOKEN, TURSO_PROTOCOL: env.TURSO_PROTOCOL })
  if (turso.kind !== 'libsql') throw new CopyRefusal('turso_settings')
  const config = { url: turso.url, authToken: turso.authToken, protocol: turso.protocol, fetch: fetcher, timeoutMs }
  if (direction === 'to-turso') {
    // With DB_BACKEND set, env.DB already is Turso: there is nothing older to copy from.
    if (env.DB_BACKEND || !env.DB) throw new CopyRefusal('source_not_d1')
    return { direction, source: createD1Driver(env.DB), target: createLibsqlLoader(config) }
  }
  if (direction !== 'to-d1') throw new CopyRefusal('direction')
  if (env.DB_BACKEND !== 'libsql') throw new CopyRefusal('source_not_turso')
  const target = env.DB_COPY_TARGET
  if (!target) throw new CopyRefusal('no_target_database')
  // The entry points hand out env.DB and env.IMPORT_DB wrapped (lib/db.ts), so the bindings are compared wrapped.
  if (guardD1(target) === guardD1(env.IMPORT_DB) || guardD1(target) === guardD1(env.DB)) throw new CopyRefusal('target_not_allowed')
  return { direction, source: createLibsqlDriver(config), target: deferredForeignKeys(createD1Driver(target)) }
}

async function query(driver: SqlDriver, sql: string, args: unknown[] = []): Promise<StmtResult> {
  const [result] = await driver.independent([stmt(sql, args)])
  if (result instanceof SqlError) throw result
  return result
}

const rowsOf = async <T>(driver: SqlDriver, sql: string, args: unknown[] = []): Promise<T[]> => (await query(driver, sql, args)).rows as unknown as T[]

/**
 * Records on the database being left that the copy is about to go live, in one statement that only succeeds while that
 * database still holds this move's lock, so no sale can have been made on it since. `abort` never lifts a lock so marked.
 */
export async function leaveOldDatabase(env: CopyEnv, direction: CopyDirection, jobId: string, fetcher: typeof fetch = (input, init) => fetch(input, init)): Promise<void> {
  let changes = 0
  try {
    let old: SqlDriver
    if (direction === 'to-turso') {
      const d1 = env.DB_BACKEND ? previousD1(env) : undefined
      if (!d1) throw new CopyRefusal('old_database_unreachable')
      old = createD1Driver(d1)
    } else {
      const turso = readDatabaseBackend({ DB_BACKEND: 'libsql', TURSO_DB_URL: env.TURSO_DB_URL, TURSO_AUTH_TOKEN: env.TURSO_AUTH_TOKEN, TURSO_PROTOCOL: env.TURSO_PROTOCOL })
      if (turso.kind !== 'libsql') throw new CopyRefusal('old_database_unreachable')
      old = createLibsqlDriver({ url: turso.url, authToken: turso.authToken, protocol: turso.protocol, fetch: fetcher })
    }
    const marked = await query(old, `INSERT OR REPLACE INTO system_flags (key, value, updated_at) SELECT '${MOVE_LIVE_KEY}', ?, CURRENT_TIMESTAMP
      WHERE EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.jobId') END = ?)`, [jobId, jobId])
    changes = marked.meta.changes
  } catch {
    throw new CopyRefusal('old_database_unreachable')
  }
  if (!changes) throw new CopyRefusal('old_database_unlocked')
}

/** True on a database whose copy of this move went live (leaveOldDatabase). */
export async function markedLive(driver: SqlDriver, jobId: string): Promise<boolean> {
  return (await rowsOf(driver, `SELECT 1 AS live FROM system_flags WHERE key = '${MOVE_LIVE_KEY}' AND value = ?`, [jobId])).length > 0
}

/** Takes the mark back, for an `abort` that has read the copy as never opened. */
export async function unmarkLive(driver: SqlDriver, jobId: string): Promise<void> {
  await query(driver, `DELETE FROM system_flags WHERE key = '${MOVE_LIVE_KEY}' AND value = ?`, [jobId])
}

/** True while the database still holds this move's lock, so nothing has written to it. */
export async function holdsMove(driver: SqlDriver, jobId: string): Promise<boolean> {
  return (await rowsOf(driver, "SELECT 1 AS held FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.jobId') END = ?", [jobId])).length > 0
}

/** null when the database has no such table. */
async function rowsOrNoTable<R>(driver: SqlDriver, sql: string, args: unknown[] = []): Promise<R[] | null> {
  try {
    return await rowsOf<R>(driver, sql, args)
  } catch (error) {
    if (error instanceof SqlError && /no such table/i.test(error.raw)) return null
    throw error
  }
}

/** The job row, read from the database being written; null when this database holds no such job. */
export async function readCopyJob(driver: SqlDriver, jobId: string): Promise<{ seq: number; job: CopyJob } | null> {
  // Asked of the table itself: a look in sqlite_master reads the whole schema on D1 each time.
  const rows = await rowsOrNoTable<{ seq: number; data: string }>(driver, `SELECT seq, data FROM ${COPY_JOB_TABLE} WHERE id=?`, [jobId])
  return rows?.length ? { seq: Number(rows[0].seq), job: JSON.parse(rows[0].data) as CopyJob } : null
}

/** The tables of the database to be copied that the plan would leave behind (dbCopyCore.ts). */
export async function tablesLeftBehind(ends: CopyEnds): Promise<string[]> {
  return tablesNotPlanned(await rowsOf<MasterRow>(ends.source, MASTER_SQL))
}

function searchTermsOf(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_SEARCH_TERMS || value.some((term) => typeof term !== 'string' || !term || term.length > MAX_SEARCH_TERM)) throw new CopyRefusal('search_terms')
  return value as string[]
}

/** Starts a job on an empty target. The same job id on its own target answers the job that is there; anything else in the target refuses. */
export async function createCopyJob(ends: CopyEnds, input: { jobId: string; pageRows?: unknown; searchTerms?: unknown }): Promise<CopyJob> {
  const pageRowsAsked = input.pageRows === undefined ? COPY_PAGE_ROWS : input.pageRows
  if (!Number.isInteger(pageRowsAsked) || (pageRowsAsked as number) < 1 || (pageRowsAsked as number) > COPY_PAGE_ROWS_MAX) throw new CopyRefusal('page_rows')
  const searchTerms = searchTermsOf(input.searchTerms)
  const objects = (await rowsOf<{ name: string }>(ends.target, 'SELECT name FROM sqlite_master')).filter((row) => !INTERNAL_TABLE.test(row.name))
  if (objects.length) {
    const own = await readCopyJob(ends.target, input.jobId)
    if (own && own.job.direction === ends.direction) return own.job
    throw new CopyRefusal('target_not_empty')
  }
  const job: CopyJob = {
    id: input.jobId, direction: ends.direction, state: 'running', phase: 'schema', pageRows: pageRowsAsked as number, searchTerms,
    order: [], tables: {}, at: 0, step: 0, warnings: [], search: [], failure: null, progressAt: Date.now(),
  }
  await ends.target.atomic([
    stmt(`CREATE TABLE ${COPY_JOB_TABLE}(id TEXT PRIMARY KEY, seq INTEGER NOT NULL, data TEXT NOT NULL)`),
    stmt(`INSERT INTO ${COPY_JOB_TABLE}(id, seq, data) VALUES(?, 0, ?)`, [job.id, JSON.stringify(job)]),
  ])
  return job
}

async function writeJob(target: SqlDriver, seq: number, job: CopyJob, stmts: Stmt[] = []): Promise<void> {
  job.progressAt = Date.now()
  await target.atomic([
    stmt(`SELECT CASE WHEN (SELECT seq FROM ${COPY_JOB_TABLE} WHERE id=?)=? THEN 1 ELSE json_extract('[1]','$[copy_cursor_moved]') END`, [job.id, seq]),
    ...stmts,
    stmt(`UPDATE ${COPY_JOB_TABLE} SET seq=seq+1, data=? WHERE id=?`, [JSON.stringify(job), job.id]),
  ])
}

const movedOn = (error: unknown): boolean => error instanceof SqlError && error.guardCode === 'copy_cursor_moved'

const codeOf = (error: unknown): string => (error instanceof CopyRefusal || error instanceof SqlError ? error.code : 'internal')

interface PragmaColumn { name: string; type: string; notnull: number; dflt_value: string | null; pk: number; hidden: number }
interface PragmaIndex { name: string; unique: number; partial: number; origin: string }

class Run {
  calls = 0
  private job!: CopyJob
  private seq = 0
  private cachedSourcePlan?: Promise<SchemaPlan>
  private source: SqlDriver
  private target: SqlDriver

  constructor(ends: CopyEnds) {
    const counted = (driver: SqlDriver): SqlDriver => ({
      kind: driver.kind,
      independent: (stmts, options) => { this.calls += 1; return driver.independent(stmts, options) },
      atomic: (stmts, options) => { this.calls += 1; return driver.atomic(stmts, options) },
    })
    this.source = counted(ends.source)
    this.target = counted(ends.target)
  }

  private async commit(stmts: Stmt[] = []): Promise<void> {
    await writeJob(this.target, this.seq, this.job, stmts)
    this.seq += 1
  }

  /** Writes while the old database is being read must be refused: the lock the job was started under has to be there still. */
  private async requireLock(): Promise<void> {
    const rows = await rowsOf<{ value: string }>(this.source, "SELECT value FROM system_flags WHERE key='maintenance'")
    let flag: { mode?: unknown; jobId?: unknown } | null = null
    try { flag = rows.length ? JSON.parse(rows[0].value) : null } catch { flag = null }
    if (flag?.mode !== 'database-move' || flag.jobId !== this.job.id) throw new CopyRefusal('lock_missing')
  }

  /** Works until the job ends or `budget` database calls are used; at least one unit of work each time. */
  async run(jobId: string, budget: number): Promise<CopyOutcome> {
    const found = await readCopyJob(this.target, jobId)
    if (!found) return 'gone'
    this.job = found.job
    this.seq = found.seq
    if (this.job.state !== 'running') return this.job.state
    try {
      await this.requireLock()
      const until = Date.now() + COPY_STEP_MS
      do {
        await this.advance()
      } while (this.job.state === 'running' && this.calls < budget && Date.now() < until)
      return this.job.state === 'running' ? 'more' : this.job.state
    } catch (error) {
      if (movedOn(error)) return 'stale'
      if (error instanceof SqlError && TRANSIENT.has(error.code)) throw error
      return this.fail(jobId, error)
    }
  }

  private async fail(jobId: string, error: unknown): Promise<CopyOutcome> {
    const table = error instanceof CopyRefusal && error.table ? error.table : this.tableAt()
    const committed = await readCopyJob(this.target, jobId)
    if (!committed) return 'gone'
    committed.job.state = 'failed'
    committed.job.failure = { phase: committed.job.phase, table, page: table ? committed.job.tables[table]?.pages ?? 0 : 0, code: codeOf(error) }
    await writeJob(this.target, committed.seq, committed.job)
    return 'failed'
  }

  private tableAt(): string | null {
    return this.job.phase === 'rows' || this.job.phase === 'verify' ? this.job.order[this.job.at] ?? null : null
  }

  private async plan(driver: SqlDriver): Promise<SchemaPlan> {
    return planSchema(await rowsOf<MasterRow>(driver, MASTER_SQL))
  }

  /** Read once per invocation: the schema has some 900 objects and the old database bills each one. The lock keeps it still. */
  private sourcePlan(): Promise<SchemaPlan> {
    return this.cachedSourcePlan ??= this.plan(this.source)
  }

  private advance(): Promise<void> {
    switch (this.job.phase) {
      case 'schema': return this.createSchema()
      case 'rows': return this.copyRows()
      case 'finish': return this.finish()
      case 'verify': return this.verify()
      default: throw new CopyRefusal('phase')
    }
  }

  private async createSchema(): Promise<void> {
    const plan = await this.sourcePlan()
    const tables = [...plan.tables.filter((table) => !table.virtual), ...plan.tables.filter((table) => table.virtual)]
    const byName = new Map(tables.map((table) => [table.name, table]))
    // The write lock is a row of system_flags: copied first, the new database takes no write from the first page on.
    const lockFirst = tables.filter((table) => !table.virtual).sort((a, b) => Number(b.name === 'system_flags') - Number(a.name === 'system_flags'))
    this.job.order = [...loadOrder(lockFirst), ...tables.filter((table) => table.virtual).map((table) => table.name)]
    for (const name of this.job.order) {
      const table = byName.get(name)!
      this.job.tables[name] = { cls: table.cls, virtual: table.virtual, cursor: null, rows: 0, pages: 0, rowsRead: 0, hash: EMPTY_HASH }
    }
    this.job.phase = 'rows'
    this.job.at = 0
    await this.commit(tables.map((table) => stmt(table.sql)))
  }

  private async columnsOf(name: string): Promise<{ columns: string[]; rid: string }> {
    const found = await rowsOf<PragmaColumn>(this.source, `PRAGMA table_xinfo(${quoteIdent(name)})`)
    if (found.some((column) => Number(column.hidden) > 1)) throw new CopyRefusal('generated_columns_unsupported', name)
    const columns = found.filter((column) => Number(column.hidden) === 0).map((column) => column.name)
    return { columns, rid: ridColumnFor(columns) }
  }

  private limitFor(progress: TableProgress): number {
    return Math.min(progress.limit ?? this.job.pageRows, this.job.pageRows)
  }

  /** How many rows of the next page keep it inside the byte limit. The rows sized set how many the next look asks for. */
  private async sizePage(side: SqlDriver, name: string, progress: TableProgress, columns: string[], rid: string, after: string | null, asked: number): Promise<{ rows: number; ended: boolean }> {
    const look = await query(side, sizeSql(name, columns, rid, after, asked))
    if (side === this.source) progress.rowsRead += look.meta.rowsRead ?? look.rows.length
    const sizes = look.rows as Array<{ b?: unknown }>
    // In bytes, as the limit is: reckoned in letters it asked three times the rows of a Khmer table, on every page.
    const bytes = sizes.reduce((sum, row) => sum + Number(row.b), 0)
    if (sizes.length) progress.limit = Math.max(1, Math.min(this.job.pageRows, Math.floor((COPY_PAGE_BYTES * sizes.length) / bytes)))
    return fitPage(sizes, asked)
  }

  private async readPage(progress: TableProgress, sql: string, width: number, name: string): Promise<PageRow[]> {
    const read = await query(this.source, sql)
    progress.rowsRead += read.meta.rowsRead ?? read.rows.length
    return pageRows(read.rows, width, name)
  }

  private async copyRows(): Promise<void> {
    while (this.job.at < this.job.order.length && this.job.tables[this.job.order[this.job.at]].cls !== 'copy') this.job.at += 1
    const name = this.job.order[this.job.at]
    if (name === undefined) {
      this.job.phase = 'finish'
      this.job.step = 0
      return this.commit()
    }
    const progress = this.job.tables[name]
    if (!progress.columns) Object.assign(progress, await this.columnsOf(name))
    const columns = progress.columns!
    const rid = progress.rid!
    const asked = this.limitFor(progress)
    const fit = await this.sizePage(this.source, name, progress, columns, rid, progress.cursor, asked)
    const rows = fit.rows ? await this.readPage(progress, pageSql(name, columns, rid, progress.cursor, fit.rows), columns.length, name) : []
    if (!rows.length) {
      this.job.at += 1
      return this.commit()
    }
    const chunks = chunkRows(rows, this.job.pageRows)
    for (const [index, chunk] of chunks.entries()) {
      const inserts = chunk.map((row) => insertStmt(name, rid, columns, row))
      for (const row of chunk) progress.hash = chainHash(progress.hash, row)
      progress.cursor = chunk[chunk.length - 1].rid
      progress.rows += chunk.length
      progress.pages += 1
      if (index === chunks.length - 1 && fit.ended) this.job.at += 1
      await this.commit(inserts)
    }
  }

  /** Indexes, views, the next automatic ids, the search indexes and, last, the triggers, so none fires while rows load. */
  private async finish(): Promise<void> {
    const plan = await this.sourcePlan()
    const steps: Array<() => Promise<Stmt[]>> = [
      ...[...plan.indexes, ...plan.views].map((object) => async () => [stmt(object.sql)]),
      async () => this.sequence(),
      ...plan.tables.filter((table) => table.cls === 'rebuild').map((table) => async () => [stmt(`INSERT INTO ${quoteIdent(table.name)}(${quoteIdent(table.name)}) VALUES('rebuild')`)]),
      async () => plan.triggers.map((trigger) => stmt(trigger.sql)),
    ]
    const step = steps[this.job.step]
    const stmts = step ? await step() : []
    this.job.step += 1
    if (this.job.step >= steps.length) {
      this.job.phase = 'verify'
      this.job.verifyStartedAt = Date.now()
      this.job.at = 0
      this.job.step = 0
    }
    await this.commit(stmts)
  }

  private async readSequence(driver: SqlDriver): Promise<Array<[string, string]> | null> {
    try {
      const rows = await rowsOrNoTable<{ name: string; seq: string }>(driver, 'SELECT name, CAST(seq AS TEXT) AS seq FROM sqlite_sequence ORDER BY name')
      if (!rows) return []
      return rows.filter((row) => row.name !== COPY_JOB_TABLE).map((row) => [row.name, row.seq])
    } catch (error) {
      if (error instanceof SqlError && TRANSIENT.has(error.code)) throw error
      return null
    }
  }

  private async sequence(): Promise<Stmt[]> {
    const rows = await this.readSequence(this.source)
    if (rows === null) {
      this.job.warnings.push('sequence_unreadable')
      return []
    }
    if (!rows.length) return []
    if (rows.some(([, seq]) => !/^\d{1,19}$/.test(seq))) throw new CopyRefusal('row_malformed', 'sqlite_sequence')
    return [stmt('DELETE FROM sqlite_sequence'), ...rows.map(([name, seq]) => stmt(`INSERT INTO sqlite_sequence(name, seq) VALUES(?, ${seq})`, [name]))]
  }

  private async verify(): Promise<void> {
    const name = this.job.order[this.job.at]
    if (name === undefined) return this.verifyWhole()
    const progress = this.job.tables[name]
    if (!progress.virtual && !progress.shapeDone) return this.verifyShape(name, progress)
    // A skipped table's rows and next id are never compared: sign-ins and their limits keep writing them on the database in use.
    if (progress.cls === 'copy') return this.verifyRows(name, progress)
    progress.verified = true
    this.job.at += 1
    return this.commit()
  }

  private async shapeOf(driver: SqlDriver, sql: string, ignore?: (row: Record<string, unknown>) => boolean): Promise<string> {
    const found = await rowsOf<Record<string, unknown>>(driver, sql)
    const rows = ignore ? found.filter((row) => !ignore(row)) : found
    // `seq` is only the order an engine lists indexes and foreign keys in; column and key positions (cid, seqno) stay.
    return JSON.stringify(rows.map((row) => JSON.stringify(Object.keys(row).sort().filter((key) => key !== 'seq').map((key) => [key, row[key]]))).sort())
  }

  private async sameShape(name: string, sql: string): Promise<void> {
    if (await this.shapeOf(this.source, sql) !== await this.shapeOf(this.target, sql)) throw new CopyRefusal('schema_differs', name)
  }

  /** Columns and foreign keys first, then one index per call, by structure: the stored text may be written another way. */
  private async verifyShape(name: string, progress: TableProgress): Promise<void> {
    const table = quoteIdent(name)
    if (progress.shapeAt === undefined) {
      await this.sameShape(name, `PRAGMA table_xinfo(${table})`)
      await this.sameShape(name, `PRAGMA foreign_key_list(${table})`)
      await this.sameShape(name, `PRAGMA index_list(${table})`)
      progress.shapeAt = 0
      return this.commit()
    }
    const indexes = (await rowsOf<PragmaIndex>(this.source, `PRAGMA index_list(${table})`)).map((index) => index.name).sort()
    const index = indexes[progress.shapeAt]
    if (index !== undefined) await this.sameShape(name, `PRAGMA index_xinfo(${quoteIdent(index)})`)
    progress.shapeAt += 1
    if (progress.shapeAt >= indexes.length) progress.shapeDone = true
    return this.commit()
  }

  private async verifyRows(name: string, progress: TableProgress): Promise<void> {
    const columns = progress.columns ?? (await this.columnsOf(name)).columns
    const rid = progress.rid ?? ridColumnFor(columns)
    const check = progress.check ?? (progress.check = { cursor: null, rows: 0, targetRows: 0, source: EMPTY_HASH, target: EMPTY_HASH })
    const asked = this.limitFor(progress)
    // Sized on the new database, whose rows are the same, so that the old one is read once here.
    const fit = await this.sizePage(this.target, name, progress, columns, rid, check.cursor, asked)
    // One row further at the end, on both sides, so that a row only one of them holds is seen.
    const limit = fit.ended ? Math.min(fit.rows + 1, COPY_PAGE_ROWS_MAX) : fit.rows
    const source = await this.readPage(progress, pageSql(name, columns, rid, check.cursor, limit), columns.length, name)
    const target = pageRows((await query(this.target, pageSql(name, columns, rid, check.cursor, limit))).rows, columns.length, name)
    for (const row of source) check.source = chainHash(check.source, row)
    for (const row of target) check.target = chainHash(check.target, row)
    check.rows += source.length
    check.targetRows += target.length
    if (source.length) check.cursor = source[source.length - 1].rid
    if (fit.ended) {
      // The new database first: its sizes set how far the old one was read.
      if (check.target !== progress.hash || check.targetRows !== progress.rows) throw new CopyRefusal('target_differs', name)
      if (check.source !== progress.hash || check.rows !== progress.rows) throw new CopyRefusal('source_changed', name)
      progress.verified = true
      this.job.at += 1
    } else if (check.source !== check.target) {
      throw new CopyRefusal('target_differs', name)
    }
    return this.commit()
  }

  /** What no single table shows: every object by name, next ids, foreign keys and the operator's search terms. */
  private async verifyWhole(): Promise<void> {
    if (this.job.step === 0) await this.compareObjects()
    else if (this.job.step === 1) await this.compareSequenceAndKeys()
    else {
      const searched = Object.keys(this.job.tables).filter((name) => this.job.tables[name].virtual).sort()
      const at = this.job.step - 2
      if (at >= searched.length * this.job.searchTerms.length) {
        const differs = this.job.search.find((check) => !check.same)
        if (differs) throw new CopyRefusal('search_differs', differs.table)
        for (const table of searched) {
          const code = `search_found_nothing:${table}`
          if (!this.job.search.some((check) => check.table === table && check.source > 0) && !this.job.warnings.includes(code)) this.job.warnings.push(code)
        }
        return this.compareFigures()
      }
      await this.compareSearch(searched[at % searched.length], Math.floor(at / searched.length))
    }
    this.job.step += 1
    return this.commit()
  }

  /** One part of a copied table, or one shop figure. Every difference is recorded, and the job fails when all are done. */
  private async compareFigures(): Promise<void> {
    const copied = this.job.order.filter((name) => this.job.tables[name].cls === 'copy')
    const done = this.job.figures ??= []
    const table = copied[done.length]
    const shop = SHOP_FIGURES[done.length - copied.length]
    if (table !== undefined) {
      const before = this.job.figurePart
      const part = await compareTablePart(this.source, this.target, table, before?.after ?? null)
      const rows = (before?.rows ?? 0) + part.rows
      const same = (before?.same ?? true) && part.same
      if (part.next === null) done.push({ name: table, rows, same })
      if (part.next === null && NOT_COPIED_ROWS[table]) (this.job.rowsLeftOut ??= {})[table] = await countLeftOut(this.source, table)
      this.job.figurePart = part.next === null ? undefined : { after: part.next, rows, same }
    } else if (shop) {
      done.push({ name: shop.name, same: await compareShopFigure(this.source, this.target, shop) })
    } else {
      // Read again: the lock can have been lifted during this run, and then the copy may already be behind.
      await this.requireLock()
      const differs = done.find((one) => !one.same)
      if (differs) throw new CopyRefusal('figures_differ', differs.name)
      this.job.state = 'verified'
      this.job.phase = 'done'
    }
    return this.commit()
  }

  private async compareObjects(): Promise<void> {
    const source = await this.sourcePlan()
    const target = await this.plan(this.target)
    const warn = (code: string) => { if (!this.job.warnings.includes(code)) this.job.warnings.push(code) }
    const same = (a: Array<{ name: string }>, b: Array<{ name: string }>) => JSON.stringify(a.map((one) => one.name)) === JSON.stringify(b.map((one) => one.name))
    for (const kind of ['tables', 'indexes', 'views', 'triggers'] as const) {
      if (!same(source[kind], target[kind])) {
        const there = new Set(target[kind].map((one) => one.name))
        throw new CopyRefusal('schema_differs', source[kind].find((one) => !there.has(one.name))?.name ?? null)
      }
      source[kind].forEach((one, index) => {
        const other = target[kind][index]
        if (collapseSql(one.sql) === collapseSql(other.sql)) return
        const virtual = 'virtual' in one && one.virtual
        // A table's columns and an index's columns were compared by structure; only a partial index's condition is text alone.
        if (virtual || kind === 'views' || kind === 'triggers' || (kind === 'indexes' && /\bWHERE\b/i.test(one.sql))) throw new CopyRefusal('schema_differs', one.name)
        warn(kind === 'tables' ? 'table_text_differs' : 'index_text_differs')
      })
    }
  }

  private async compareSequenceAndKeys(): Promise<void> {
    const compared = (rows: Array<[string, string]> | null) => rows && JSON.stringify(rows.filter(([name]) => classOfTable(name) !== 'skip'))
    const source = compared(await this.readSequence(this.source))
    if (source !== null && source !== compared(await this.readSequence(this.target))) throw new CopyRefusal('sequence_differs', 'sqlite_sequence')
    const skipped = (row: Record<string, unknown>) => classOfTable(String(row.table)) === 'skip'
    const broken = await this.shapeOf(this.target, 'PRAGMA foreign_key_check', skipped)
    // The source is asked only when the target has a broken reference: the check reads every row.
    if (broken !== '[]' && broken !== await this.shapeOf(this.source, 'PRAGMA foreign_key_check', skipped)) throw new CopyRefusal('foreign_key_differs')
  }

  private async compareSearch(table: string, term: number): Promise<void> {
    const name = quoteIdent(table)
    const sql = `SELECT rowid AS id FROM ${name} WHERE ${name} MATCH ? ORDER BY rank, rowid LIMIT ${SEARCH_LIMIT}`
    const match = `"${this.job.searchTerms[term].replace(/"/g, '""')}"`
    const source = (await rowsOf<{ id: number }>(this.source, sql, [match])).map((row) => row.id)
    const target = (await rowsOf<{ id: number }>(this.target, sql, [match])).map((row) => row.id)
    this.job.search.push({ table, term, source: source.length, target: target.length, same: JSON.stringify(source) === JSON.stringify(target) })
  }
}

/** One invocation's share of the job. A transient database error is thrown (the message is retried); any other failure is recorded on the job. */
export async function runCopyStep(ends: CopyEnds, jobId: string, budget: number): Promise<CopyOutcome> {
  return new Run(ends).run(jobId, budget)
}

async function change(ends: CopyEnds, jobId: string, apply: (job: CopyJob) => void): Promise<CopyJob> {
  const found = await readCopyJob(ends.target, jobId)
  if (!found) throw new CopyRefusal('unknown_job')
  apply(found.job)
  await writeJob(ends.target, found.seq, found.job)
  return found.job
}

/** Continues a running or interrupted job. A failed comparison cannot be resumed. */
export function resumeCopyJob(ends: CopyEnds, jobId: string): Promise<CopyJob> {
  return change(ends, jobId, (job) => {
    if (job.state === 'verified' || job.state === 'aborted') throw new CopyRefusal('job_finished')
    if (job.failure && VERDICTS.has(job.failure.code)) throw new CopyRefusal('job_needs_new_target')
    job.state = 'running'
    job.failure = null
  })
}

/** Compares everything again, from the first table: for the rehearsal's controls and for a last look before the switch. */
export function reverifyCopyJob(ends: CopyEnds, jobId: string): Promise<CopyJob> {
  return change(ends, jobId, (job) => {
    if (job.state === 'aborted' || (job.phase !== 'verify' && job.phase !== 'done')) throw new CopyRefusal('job_not_copied')
    Object.assign(job, { state: 'running', phase: 'verify', verifyStartedAt: Date.now(), at: 0, step: 0, search: [], figures: [], figurePart: undefined, failure: null })
    for (const progress of Object.values(job.tables)) {
      delete progress.check
      delete progress.shapeAt
      delete progress.shapeDone
      delete progress.verified
    }
  })
}

export function abortCopyJob(ends: CopyEnds, jobId: string): Promise<CopyJob> {
  return change(ends, jobId, (job) => { job.state = 'aborted' })
}

export interface DatabaseCopyMessage { kind: 'database-copy'; jobId: string; direction: CopyDirection }

export interface CopyQueueEnv extends CopyEnv {
  BACKUP_QUEUE?: Queue
  PLAN_TIER?: 'free' | 'paid'
}

/** Half of the calls one invocation may make (lib/planTier.ts); the rest is headroom, and the next message goes on. */
export const copyStepBudget = (env: CopyQueueEnv): number => Math.floor(getPlanLimits(env as never).d1QueriesPerInvocation / 2)

/**
 * One queue message: one share of the job, then the next message. Throws only for an error worth a retry. When somebody else
 * moved the job on, that can have been this message's own earlier try, whose answer was lost: it looks again a minute later
 * instead of leaving the job to nobody. Two messages take turns that way; the job's end ends both.
 */
export async function runCopyMessage(env: CopyQueueEnv, message: DatabaseCopyMessage): Promise<CopyOutcome> {
  let ends: CopyEnds
  try { ends = copyEnds(env, message.direction, undefined, COPY_REQUEST_MS) } catch (error) {
    console.error('[database-copy] not started', message.jobId, codeOf(error))
    return 'gone'
  }
  const outcome = await runCopyStep(ends, message.jobId, copyStepBudget(env))
  if (outcome === 'more') await env.BACKUP_QUEUE!.send(message)
  else if (outcome === 'stale') await env.BACKUP_QUEUE!.send(message, { delaySeconds: 60 })
  else console.log('[database-copy] ended', message.jobId, outcome)
  return outcome
}

/** A running job that has not moved for this long most likely has no message left; one that still waits for lost answers does no harm beside a new one. */
export const COPY_STALLED_MS = 20 * 60_000

/** What may leave the server: names of tables and figures, counts and fixed codes. The search terms, every row and every figure stay behind. */
export function copySummary(job: CopyJob): Record<string, unknown> {
  const stalled = job.state === 'running' && Date.now() - (job.progressAt ?? 0) > COPY_STALLED_MS
  return {
    jobId: job.id, direction: job.direction, state: stalled ? 'stalled' : job.state, progressAt: new Date(job.progressAt ?? 0).toISOString(), phase: job.phase, pageRows: job.pageRows, failure: job.failure,
    warnings: job.warnings, search: job.search, figures: job.figures ?? [], rowsLeftOut: job.rowsLeftOut ?? {},
    notCompared: job.order.filter((name) => job.tables[name].cls === 'skip'),
    tables: job.order.map((name) => {
      const progress = job.tables[name]
      return { name, class: progress.cls, rows: progress.rows, pages: progress.pages, rowsRead: progress.rowsRead, verified: progress.cls === 'copy' && progress.verified === true }
    }),
  }
}
