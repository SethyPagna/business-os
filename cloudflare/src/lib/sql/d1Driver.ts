import { type SqlDriver, type Stmt, type StmtMeta, type StmtResult, isWriteSql, toSqlValue } from './driver'
import { SqlError, type SqlErrorCode, guardCodeOf } from './errors'

// The retry decision is lib/db.ts's isRetryableD1Error, reproduced without editing db.ts:
// scripts/test-sql-d1-classification-pure.cjs pins both to the same answer for every message.
const TRANSIENT = /network|timeout|timed out|internal error|too many requests|busy|reset|ECONNRESET|fetch failed|D1_ERROR/i
const QUEUE_OVERLOAD = /D1 DB is overloaded|Requests queued for too long/i
const QUOTA_EXCEEDED = /Your account has exceeded D1's (?:free tier daily row (?:read|write) limit|maximum account storage limit)|Exceeded maximum DB size/i
const DETERMINISTIC = /CPU time limit|exceeded its CPU time limit|too many SQL variables|variable number must be between|no such (table|column|function)|constraint failed|syntax error|datatype mismatch|ambiguous column|incomplete input|bad JSON path/i

const CPU = /CPU time limit/i
const TOO_LARGE = /too many SQL variables|variable number must be between|Expression tree is too large|statement too long|string or blob too big/i
const SYNTAX_SCHEMA = /no such (?:table|column|function)|syntax error|ambiguous column|incomplete input|bad JSON path/i
const TYPE = /D1_TYPE_ERROR|datatype mismatch|SQL_TYPE_ERROR/i
const NETWORK = /network|timeout|timed out|reset|ECONNRESET|fetch failed/i
const BUSY = /busy|too many requests/i
const INTERNAL = /internal error/i

export function isRetryableMessage(message: string): boolean {
  return !DETERMINISTIC.test(message) && !QUEUE_OVERLOAD.test(message) && !QUOTA_EXCEEDED.test(message) && TRANSIENT.test(message)
}

/** `network` here means the answer was lost, not that the statement failed: for a write the caller cannot know whether it committed. */
function codeOf(message: string, guardCode: string | undefined): SqlErrorCode {
  if (QUOTA_EXCEEDED.test(message)) return 'quota_blocked'
  if (QUEUE_OVERLOAD.test(message)) return 'overloaded'
  if (CPU.test(message)) return 'cpu'
  if (guardCode !== undefined) return 'guard'
  if (TOO_LARGE.test(message)) return 'too_large'
  if (TYPE.test(message)) return 'type'
  if (/constraint failed/i.test(message)) return 'constraint'
  if (SYNTAX_SCHEMA.test(message)) return 'syntax_schema'
  if (NETWORK.test(message)) return 'network'
  if (BUSY.test(message)) return 'busy'
  if (INTERNAL.test(message)) return 'network'
  return 'unknown'
}

/** A lost answer (a network-shaped text, or "internal error") is `outcome_unknown` for a write and a retryable `network` error for a read. D1 never says whether a lost write committed, so a write is never marked retryable. `retryable` is true only for `busy` and `network`; `legacyTextRetry` keeps the old text decision of lib/db.ts. */
export function classifyD1Error(error: unknown, stepIndex?: number, write = true): SqlError {
  if (error instanceof SqlError) return stepIndex === undefined || error.stepIndex !== undefined ? error : error.atStep(stepIndex)
  const raw = error instanceof Error ? error.message : String(error)
  const guardCode = guardCodeOf(raw)
  const found = codeOf(raw, guardCode)
  const code = found === 'network' && write ? 'outcome_unknown' : found
  return new SqlError({ code, retryable: code === 'busy' || code === 'network', raw, guardCode, stepIndex, cause: error, legacyTextRetry: isRetryableMessage(raw) })
}

interface D1Meta {
  duration?: number
  rows_read?: number
  rows_written?: number
  changes?: number
  last_row_id?: number | string
  served_by_region?: string
  served_by_primary?: boolean
}

function normalizeMeta(meta: D1Meta | undefined): StmtMeta {
  const lastRowId = meta?.last_row_id
  return {
    rowsRead: typeof meta?.rows_read === 'number' ? meta.rows_read : null,
    rowsWritten: typeof meta?.rows_written === 'number' ? meta.rows_written : null,
    durationMs: typeof meta?.duration === 'number' ? meta.duration : null,
    changes: meta?.changes ?? 0,
    changesCountTriggers: true,
    lastRowId: lastRowId === undefined || lastRowId === null ? null : Number(lastRowId),
    servedBy: `d1:${meta?.served_by_region ?? 'unknown'}`,
  }
}

function normalize(result: D1Result<Record<string, unknown>>): StmtResult {
  return { rows: result.results ?? [], meta: normalizeMeta(result.meta as D1Meta | undefined) }
}

function prepare(d1: D1Database, one: Stmt): D1PreparedStatement {
  return d1.prepare(one.sql).bind(...one.args.map(toSqlValue))
}

export function createD1Driver(d1: D1Database): SqlDriver {
  return {
    kind: 'd1',
    async independent(stmts) {
      return Promise.all(stmts.map(async (one): Promise<StmtResult | SqlError> => {
        try {
          return normalize(await prepare(d1, one).all<Record<string, unknown>>())
        } catch (error) {
          return classifyD1Error(error, undefined, isWriteSql(one.sql))
        }
      }))
    },
    async atomic(stmts) {
      let prepared: D1PreparedStatement[]
      let built = 0
      try {
        prepared = stmts.map((one) => { const next = prepare(d1, one); built += 1; return next })
      } catch (error) {
        throw classifyD1Error(error, built)
      }
      try {
        return (await d1.batch<Record<string, unknown>>(prepared)).map(normalize)
      } catch (error) {
        throw classifyD1Error(error, undefined, stmts.some((one) => isWriteSql(one.sql)))
      }
    },
  }
}
