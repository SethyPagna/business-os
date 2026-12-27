import { SqlError } from './errors'

export type SqlValue = null | number | string | Uint8Array

/** Positional only: `@name` to `?N` stays in D1Compat. */
export interface Stmt {
  sql: string
  args: SqlValue[]
}

export interface StmtMeta {
  rowsRead: number | null
  rowsWritten: number | null
  durationMs: number | null
  /** D1 includes trigger-written rows (`changesCountTriggers: true`); SQLite and libSQL count the statement's own rows. Callers ask only "did the target row change". */
  changes: number
  changesCountTriggers: boolean
  lastRowId: number | null
  servedBy: string
}

export interface StmtResult<R = Record<string, unknown>> {
  rows: R[]
  meta: StmtMeta
}

export interface CallOptions {
  /** libSQL only: cut this call off sooner than the driver's own limit. */
  timeoutMs?: number
}

export interface AtomicOptions extends CallOptions {
  readOnly?: boolean
}

export interface SqlDriver {
  readonly kind: 'd1' | 'libsql'
  /** Per-statement outcome, never atomic: a failing statement rejects only itself. */
  independent(stmts: Stmt[], options?: CallOptions): Promise<Array<StmtResult | SqlError>>
  /** All or nothing. Throws a SqlError. `stepIndex` names the failing statement on libSQL only; D1 does not say which statement of a batch failed (`stepIndex` is set on D1 only for a value that could not be bound). Never decide from it.
   *  `readOnly` is set knowingly by the caller for a batch of reads: libSQL then opens a deferred transaction that takes no write lock (every read sees one snapshot, taken at the first read, and a write inside it may answer busy); D1 ignores it. */
  atomic(stmts: Stmt[], options?: AtomicOptions): Promise<StmtResult[]>
}

// Leading blanks and comments. A block comment ends at its FIRST close, so a write between two comments is never skipped over.
const LEAD = String.raw`^(?:\s|--[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*`
const READ_SQL = new RegExp(`${LEAD}(?:select|explain)\\b`, 'i')
const WITH_SQL = new RegExp(`${LEAD}with\\b`, 'i')
// replace( is the text function; the REPLACE statement is never followed by a bracket.
const WRITE_WORD = /\b(?:insert|update|delete|replace(?!\s*\())\b/i

/** Errs only toward "write" (PRAGMA, VALUES and a WITH that mentions a data-changing word all count), so a write is never mistaken for a read. */
export function isWriteSql(sql: string): boolean {
  if (READ_SQL.test(sql)) return false
  return !(WITH_SQL.test(sql) && !WRITE_WORD.test(sql))
}

const refuse = (raw: string): never => {
  throw new SqlError({ code: 'type', retryable: false, raw })
}

/** The edge rule: booleans become 0/1, integral bigints become numbers, everything unrepresentable is refused instead of being stored as something else. */
export function toSqlValue(value: unknown): SqlValue {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
      return value
    case 'number':
      return Number.isFinite(value) ? value : refuse('SQL_TYPE_ERROR: a non-finite number cannot be bound')
    case 'boolean':
      return value ? 1 : 0
    case 'bigint':
      return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(value)
        : refuse('SQL_TYPE_ERROR: a bigint outside the safe integer range cannot be bound exactly')
    case 'undefined':
      return refuse('SQL_TYPE_ERROR: undefined cannot be bound')
    default:
      if (value instanceof Uint8Array) return value
      if (value instanceof ArrayBuffer) return new Uint8Array(value)
      if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      return refuse(`SQL_TYPE_ERROR: a ${Object.prototype.toString.call(value)} cannot be bound`)
  }
}

export function stmt(sql: string, args: readonly unknown[] = []): Stmt {
  return { sql, args: args.map(toSqlValue) }
}
