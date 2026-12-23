// D1 database adapter.
//
// The original backend (backend/src/postgresDatabase.ts) exposes a
// synchronous db.prepare(sql).get(params)/.all(params)/.run(params) API,
// built to keep route code written against better-sqlite3's synchronous
// interface working after moving to Postgres via a native sync bridge.
//
// D1 has no synchronous mode -- everything is async, which is the
// Workers-native and correct way to do it. Route handlers in this codebase
// are already async (wrapped in asyncRoute), so porting a route is
// mechanical: change `db.prepare(sql).get(params)` to
// `await db.prepare(sql).get(params)`, keep the SQL as-is.
//
// D1's bind() is positional (`?`), not named. The existing SQL throughout
// the backend uses SQLite-native named placeholders (`@paramName`) --
// D1 IS SQLite, so nothing else about the SQL needs to change. This adapter
// only translates `@paramName` -> positional `?` and reorders a params
// object into a positional bind array, in the same spirit as (but much
// simpler than) backend/src/db/postgresQueryCompat.ts, which additionally
// had to work around Postgres syntax differences that don't apply here.

export type BindParams = Record<string, unknown> | unknown[] | undefined
// Workflow-specific fenced adapter shares this entrypoint with D1Compat.
export { getImportFencedDb, withImportMaintenanceWriteFence, isImportMaintenanceFenceError, ImportMaintenanceFenceError } from './importMaintenanceFence'

export interface D1CompatPreparedStatement {
  get<T = Record<string, unknown>>(params?: BindParams): Promise<T | undefined>
  all<T = Record<string, unknown>>(params?: BindParams): Promise<T[]>
  getOnce?<T = Record<string, unknown>>(params?: BindParams): Promise<T | undefined>
  allOnce?<T = Record<string, unknown>>(params?: BindParams): Promise<T[]>
  run(params?: BindParams): Promise<{ changes: number; lastInsertRowid: number }>
}

function translate(sql: string, params: BindParams): { sql: string; values: unknown[] } {
  if (Array.isArray(params)) {
    return { sql, values: params }
  }
  const map = params || {}
  const values: unknown[] = []
  const slots = new Map<string, number>()
  let positional = false
  const translatedSql = sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\r\n]*|\/\*[\s\S]*?\*\/|@(\w+)|(\?\d*)/g, (match, name: string | undefined, position: string | undefined) => {
    if (position !== undefined) positional = true
    if (name === undefined) return match
    let slot = slots.get(name)
    if (slot === undefined) {
      values.push((map as Record<string, unknown>)[name] ?? null)
      slot = values.length
      slots.set(name, slot)
    }
    return `?${slot}`
  })
  if (slots.size && positional) throw new Error('Cannot mix named and positional SQL parameters')
  return { sql: translatedSql, values }
}

// D1 (like any networked database) occasionally throws a transient error
// that has nothing to do with the query itself -- a dropped connection to
// the storage backend, a momentary internal error, etc. This was showing up
// to users as e.g. "Write failed - data not saved: Internal Server Error
// (operation: actionHistory:create)", which then worked fine on a page
// refresh (i.e. the *same* query, retried, succeeded) -- the textbook
// signature of a transient fault with no retry, not a real/permanent one.
// Real errors (a bad column name, a constraint violation, a malformed
// query) are deterministic and will fail again identically on retry, so
// this only retries errors whose message looks infrastructure-related, and
// only once, after a short delay.
const TRANSIENT_D1_ERROR_PATTERN = /network|timeout|timed out|internal error|too many requests|busy|reset|ECONNRESET|fetch failed|D1_ERROR/i

// D1's queue-overload response means the database is already too congested
// to start this operation. Retrying the same statement 200ms later keeps the
// request in flight and adds another queued operation during the incident.
// Surface it immediately so the caller can back off at the request/job level.
const D1_QUEUE_OVERLOAD_ERROR_PATTERN = /D1 DB is overloaded|Requests queued for too long/i

const D1_QUOTA_EXCEEDED_ERROR_PATTERN = /Your account has exceeded D1's (?:free tier daily row (?:read|write) limit|maximum account storage limit)|Exceeded maximum DB size/i

// Checked BEFORE the transient pattern, because D1 prefixes essentially
// every error it surfaces with `D1_ERROR:` -- which the pattern above
// matches -- so without this list a bad column name, a constraint
// violation or an over-long parameter list was retried once, doubling its
// CPU cost inside a Worker that is already fighting a CPU limit, and
// arriving at the identical failure. These messages come from SQLite
// itself and are deterministic by definition: the same statement with the
// same bindings fails the same way every time.
//
// `too many SQL variables` is the specific one that motivated this: it is
// D1's 100-bound-parameter limit (see lib/sqlBinding.ts), and the old
// bare `too many` alternative in the pattern above classified it as
// transient. `too many requests` -- rate limiting -- really is transient
// and is kept.
// A CPU-limit reset is not a transient transport failure. Replaying the same
// statement immediately consumes the same budget again and can fan one bad
// request out into failures in unrelated reads (health/import tracker/etc.).
// Callers that can safely adapt work (for example the chunked import writer)
// already handle this class explicitly; ordinary requests must fail once.
const DETERMINISTIC_SQL_ERROR_PATTERN = /CPU time limit|exceeded its CPU time limit|too many SQL variables|variable number must be between|no such (table|column|function)|constraint failed|syntax error|datatype mismatch|ambiguous column|incomplete input|bad JSON path/i

export function isRetryableD1Error(error: unknown): boolean {
  // The libSQL driver (lib/sql) says itself whether a call may be repeated; its texts are not read.
  if ((error as { name?: unknown } | null)?.name === 'SqlError') return (error as { retryable?: unknown }).retryable === true
  const message = error instanceof Error ? error.message : String(error)
  return !DETERMINISTIC_SQL_ERROR_PATTERN.test(message)
    && !D1_QUEUE_OVERLOAD_ERROR_PATTERN.test(message)
    && !D1_QUOTA_EXCEEDED_ERROR_PATTERN.test(message)
    && TRANSIENT_D1_ERROR_PATTERN.test(message)
}

async function withD1Retry<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    // `waited`: the libSQL facade has already spent its whole wait on a busy database.
    if (!isRetryableD1Error(error) || (error as { waited?: unknown } | null)?.waited === true) throw error
    await new Promise((resolve) => setTimeout(resolve, 200))
    return run()
  }
}

// Per-request metrics (lib/requestMetrics.ts). Looked up through a global
// Symbol.for hook, not imported, so this module keeps zero new dependencies
// for the pure tests that load it on its own; an absent hook is a no-op. The
// key must match REQUEST_METRICS_HOOK_KEY there (enforced by
// scripts/test-request-metrics-pure.cjs).
const REQUEST_METRICS_HOOK = Symbol.for('business-os.request-metrics.v1')
// One entry per D1 round trip (an attempt): the wall-clock measured around
// the call, and the per-statement metas it returned (null when it threw).
// Never the SQL text or bound values.
type D1MetricsHook = { d1Call(wallMs: number, metas: unknown[] | null): void; d1Start?(statements: number): void }

function metricsHook(): D1MetricsHook | undefined {
  return (globalThis as unknown as Record<symbol, D1MetricsHook | undefined>)[REQUEST_METRICS_HOOK]
}

// Wall-clock around the call itself. In workerd the clock only advances
// across I/O, which is exactly what this brackets, so wall minus D1's own
// meta.duration is the Worker<->D1 network round trip.
const clockMs = (): number => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())

// Times EACH attempt (so withD1Retry's back-off sleep is never counted as
// round trip) and reports it to the request's metrics, if any.
function timedAttempt<R>(attempt: () => Promise<R>, metas: (result: R) => unknown[], statements = 1): () => Promise<R> {
  return async () => {
    const hook = metricsHook()
    if (!hook) return attempt()
    hook.d1Start?.(statements)
    const started = clockMs()
    let result: R
    try {
      result = await attempt()
    } catch (error) {
      hook.d1Call(clockMs() - started, null)
      throw error
    }
    hook.d1Call(clockMs() - started, metas(result))
    return result
  }
}

function metered<R>(attempt: () => Promise<R>, metas: (result: R) => unknown[], statements = 1): Promise<R> {
  return withD1Retry(timedAttempt(attempt, metas, statements))
}

const metaOf = (result: { meta?: unknown }) => [result?.meta]
const metasOf = (results: Array<{ meta?: unknown }>) => (Array.isArray(results) ? results.map((result) => result?.meta) : [])

// ---------------------------------------------------------------------------
// product_batches replace guard (owner decision 20 Nov 2026, deploy 11).
//
// REPLACE INTO / INSERT OR REPLACE INTO / UPDATE OR REPLACE on product_batches
// deletes a conflicting lot row WITHOUT running delete triggers (SQLite's
// recursive_triggers is off), which can leave positive branch_batch_stock
// pointing at a lot that no longer exists. Migration 0155 once guarded this with
// an AFTER INSERT trigger that scanned all positive stock on EVERY new lot
// (about 45,000 rows read per lot); 0320 drops that trigger and this guard takes
// its place at zero reads: the statement is refused before it is sent. The
// DELETE, id-update and orphaning-update triggers of 0155 stay.
//
// Every D1 statement of the Worker passes through a database object wrapped by
// guardD1(): D1Compat wraps its binding in its constructor, and the Worker's
// fetch/queue/scheduled entry points wrap env.DB and env.IMPORT_DB, so the raw
// env.DB.prepare()/batch()/exec() paths (restore, product writes, stock
// transactions, dataset operations) are covered too. A restore uses plain INSERT
// after clearing the tables, so it is unaffected. scripts/test-lot-replace-guard-pure.cjs
// pins this and sweeps the repository for any statement that would reach it.
// ---------------------------------------------------------------------------
export class ProductBatchesReplaceRefusedError extends Error {
  constructor() {
    super('Refused: a statement that replaces a product_batches row (REPLACE INTO, INSERT OR REPLACE, UPDATE OR REPLACE) can orphan positive branch stock. Nothing was written. Use INSERT, INSERT OR IGNORE or an upsert (ON CONFLICT DO UPDATE).')
    this.name = 'ProductBatchesReplaceRefusedError'
  }
}

const SQL_NOISE = /'((?:[^']|'')*)'|--[^\r\n]*|\/\*[\s\S]*?\*\/|"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|\[([^\]]*)\]/g
const LOT_TABLE = '(?:[A-Za-z_]\\w*\\s*\\.\\s*)?product_batches\\b'
const LOT_REPLACE = new RegExp('\\b(?:INSERT\\s+OR\\s+REPLACE|REPLACE)\\s+INTO\\s+' + LOT_TABLE + '|\\bUPDATE\\s+OR\\s+REPLACE\\s+' + LOT_TABLE, 'i')

/** True when the SQL text would replace a product_batches row, in any case and spacing, with or without a schema prefix or identifier quotes. Comments and string literals are ignored. */
export function replacesProductBatchesRow(sql: string): boolean {
  if (typeof sql !== 'string') return false
  const flat = sql.replace(SQL_NOISE, (_match, sq: string | undefined, dq: string | undefined, bt: string | undefined, br: string | undefined) => {
    const ident = sq ?? dq ?? bt ?? br
    return ident !== undefined && /^\w+$/.test(ident) ? ` ${ident} ` : ' '
  })
  return LOT_REPLACE.test(flat)
}

export function assertNoProductBatchesReplace(sql: string): void {
  if (replacesProductBatchesRow(sql)) throw new ProductBatchesReplaceRefusedError()
}

const D1_GUARDED = Symbol.for('business-os.product-batches-replace-guard.v1')

const GUARDED_D1 = new WeakMap<object, object>()

/** The same D1 database, refusing a product_batches replace at prepare()/exec(). Idempotent; a missing database is returned as is. The wrapper of one binding is always the same object: module caches key a WeakMap on env.DB, and a fresh wrapper per access would miss them and repeat their probes. */
export function guardD1<T extends object | undefined | null>(d1: T): T {
  if (!d1 || (d1 as Record<symbol, unknown>)[D1_GUARDED]) return d1
  const known = GUARDED_D1.get(d1 as object)
  if (known) return known as T
  const guardSession = (session: object): object => new Proxy(session, { get: (target, prop) => {
    const value = Reflect.get(target, prop, target)
    if (typeof value !== 'function') return value
    if (prop === 'prepare') return (sql: string) => { assertNoProductBatchesReplace(sql); return value.call(target, sql) }
    return value.bind(target)
  } })
  const guarded = new Proxy(d1 as object, { get: (target, prop) => {
    if (prop === D1_GUARDED) return true
    const value = Reflect.get(target, prop, target)
    if (typeof value !== 'function') return value
    if (prop === 'prepare' || prop === 'exec') return (sql: string, ...rest: unknown[]) => { assertNoProductBatchesReplace(sql); return value.call(target, sql, ...rest) }
    if (prop === 'withSession') return (...args: unknown[]) => guardSession(value.apply(target, args))
    return value.bind(target)
  } })
  GUARDED_D1.set(d1 as object, guarded)
  return guarded as T
}

const GUARDED_ENVS = new WeakMap<object, object>()

// env.DB when DB_BACKEND is set: lib/sql/selectBackend.ts answers it (Turso, or a database that refuses). Never the D1 binding.
function selectedDatabase(env: object): D1Database {
  const select = (globalThis as unknown as Record<symbol, ((env: object) => D1Database) | undefined>)[Symbol.for('business-os.database-backend.v1')]
  if (!select) throw new Error('DB_BACKEND is set but the backend selector is not loaded; refusing to use D1')
  return select(env)
}

/** env with DB and IMPORT_DB wrapped by guardD1, for the Worker's entry points. Every other binding is returned untouched. IMPORT_DB stays D1 whatever DB is. */
export function guardEnvDatabases<E extends object>(env: E): E {
  if (!env || typeof env !== 'object') return env
  const cached = GUARDED_ENVS.get(env)
  if (cached) return cached as E
  const wrapped = new Proxy(env, { get: (target, prop) => {
    if (prop === 'DB' && (target as { DB_BACKEND?: unknown }).DB_BACKEND) return guardD1(selectedDatabase(target))
    const value = Reflect.get(target, prop, target)
    return (prop === 'DB' || prop === 'IMPORT_DB') && value && typeof value === 'object' ? guardD1(value) : value
  } })
  GUARDED_ENVS.set(env, wrapped)
  ENV_BEHIND.set(wrapped, env)
  return wrapped
}

const ENV_BEHIND = new WeakMap<object, object>()

/** The D1 binding behind a selected backend: the database the shop moved from. Only the database copy's `unlock` asks. */
export function previousD1(env: object): D1Database | undefined {
  return guardD1(((ENV_BEHIND.get(env) ?? env) as { DB?: D1Database }).DB)
}

class D1CompatStatement {
  constructor(private readonly db: D1Database, private readonly sql: string) {}

  private bound(params: BindParams) {
    const { sql, values } = translate(this.sql, params)
    return this.db.prepare(sql).bind(...values)
  }

  // Row 0 of all(), not first(): first() returns no meta, so its rows could
  // not be counted. It is the same request -- workerd's D1 first() sends the
  // identical '/query' ROWS_AND_COLUMNS call as all(), maps it with the same
  // toArrayOfObjects(), and returns results.at(0) or null -- so the database
  // does the same work and the value is the same (parity proven in
  // scripts/test-request-metrics-pure.cjs for no row, one row, many rows and
  // null columns).
  async get<T = Record<string, unknown>>(params?: BindParams): Promise<T | undefined> {
    const result = await metered(() => this.bound(params).all<T>(), metaOf)
    return result.results?.[0] ?? undefined
  }

  async all<T = Record<string, unknown>>(params?: BindParams): Promise<T[]> {
    const result = await metered(() => this.bound(params).all<T>(), metaOf)
    return result.results ?? []
  }

  async getOnce<T = Record<string, unknown>>(params?: BindParams): Promise<T | undefined> {
    const result = await timedAttempt(() => this.bound(params).all<T>(), metaOf)()
    return result.results?.[0] ?? undefined
  }

  async allOnce<T = Record<string, unknown>>(params?: BindParams): Promise<T[]> {
    const result = await timedAttempt(() => this.bound(params).all<T>(), metaOf)()
    return result.results ?? []
  }

  async run(params?: BindParams): Promise<{ changes: number; lastInsertRowid: number }> {
    const result = await metered(() => this.bound(params).run(), metaOf)
    return {
      changes: result.meta?.changes ?? 0,
      lastInsertRowid: Number(result.meta?.last_row_id ?? 0),
    }
  }
}

export class D1Compat {
  // The database that holds the bulk import STAGING tables
  // (import_job_rows, import_job_source_rows). Defaults to THIS database, so
  // every single-DB environment -- local dev, the pure-test harnesses, and
  // any deployment without the optional IMPORT_DB binding -- behaves exactly
  // as it did before the split. getDb() below points it at a separate D1
  // (IMPORT_DB) when that binding exists, which is what keeps the hundreds of
  // MB of regenerable per-row import staging out of the operational database.
  // Only the handful of code paths that touch those two staging tables use
  // db.staging; every other table keeps using db directly, because a
  // db.batch() is atomic only WITHIN one database and there are no cross-DB
  // JOINs -- so nothing that must be atomic with, or joined to, operational
  // data may live here (the import_*_commits/guards idempotency ledgers and
  // import_auto_merges deliberately stay on the main DB for that reason).
  staging: D1Compat

  private readonly d1: D1Database

  constructor(d1: D1Database) {
    this.d1 = guardD1(d1)
    this.staging = this
  }

  prepare(sql: string): D1CompatPreparedStatement {
    return new D1CompatStatement(this.d1, sql)
  }

  // Real atomic multi-statement write, using D1's actual db.batch() API.
  // Confirmed behavior (Cloudflare docs + independent verification): batched
  // statements execute as a single SQLite transaction -- if any statement
  // throws, the whole batch rolls back, nothing is partially written.
  //
  // Real constraint to design around, not paper over: batch() only rolls
  // back on a thrown exception (e.g. a constraint violation) -- NOT on
  // "zero rows affected" or other application-level conditions, and you
  // cannot branch on one statement's result before building the next
  // statement in the same batch (no interleaving reads and writes
  // atomically). This is exactly why callers like routes/sales.ts validate
  // (e.g. check stock availability) as a separate read *before* building
  // the batch, then send every write as one atomic unit -- same shape the
  // original backend/src/routes/sales.ts already uses.
  private prepareBatch(statements: Array<{ sql: string; params?: BindParams }>): D1PreparedStatement[] {
    return statements.map(({ sql, params }) => {
      const { sql: translatedSql, values } = translate(sql, params)
      return this.d1.prepare(translatedSql).bind(...values)
    })
  }

  async batch(statements: Array<{ sql: string; params?: BindParams }>): Promise<D1Result[]> {
    const prepared = this.prepareBatch(statements)
    // One meta per statement: a batch of N counts as N statements.
    return metered(() => this.d1.batch(prepared), metasOf, statements.length)
  }

  /** Explicit single-attempt atomic write. Only callers with durable idempotency
   * and subsequent-request recovery should opt in. A rejected promise may mean
   * the batch committed but its acknowledgement was lost; do not infer rollback.
   * Existing batch/read retry behavior deliberately remains unchanged.
   */
  async batchOnce(statements: Array<{ sql: string; params?: BindParams }>): Promise<D1Result[]> {
    // Single attempt by contract: timed, never retried.
    return timedAttempt(() => this.d1.batch(this.prepareBatch(statements)), metasOf, statements.length)()
  }

  async transaction<T>(fn: (db: D1Compat) => Promise<T>): Promise<T> {
    // See batch() above for the real atomic primitive. This pass-through
    // exists only for read-only call sites that don't need atomicity;
    // anywhere writes must be atomic, use batch() directly and design the
    // validate-then-batch-write shape, not this method.
    return fn(this)
  }
}

export function getDb(env: { DB: D1Database; IMPORT_DB?: D1Database }): D1Compat {
  const db = new D1Compat(env.DB)
  // Route the bulk import staging tables to their own D1 when the optional
  // IMPORT_DB binding is present (production). Without it, db.staging stays
  // pointed at the main DB (see the field's comment) and everything works
  // against a single database exactly as before.
  if (env.IMPORT_DB) db.staging = new D1Compat(env.IMPORT_DB)
  return db
}

// Shared boolean-coercion for DB columns that store 0/1 but can be sent as
// a real JS boolean, a number, or a string (form/URL-encoded inputs, or a
// value round-tripped through JSON as text) -- "false"/"0"/"no"/"off" must
// resolve to 0, not to JS's own truthiness (which treats every non-empty
// string, including the literal string "false", as truthy). Moved here
// (previously a private, non-exported copy inside routes/branches.ts) so
// lib/reviewApply.ts's branch appliers can share the exact same coercion
// instead of re-approximating it with plain `value ? 1 : 0`, which silently
// disagreed with this on a string "false"/"0" input -- caught while
// auditing direct-write vs. review-apply paths for drift this session (the
// same class of bug as the products/create/product branch_stock fix
// logged in progress.md).
export function toDbBool(value: unknown, fallback: 0 | 1 = 1): 0 | 1 {
  if (value == null || value === '') return fallback
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return value ? 1 : 0
  const normalized = String(value).trim().toLowerCase()
  return ['1', 'true', 'yes', 'on'].includes(normalized) ? 1 : 0
}
