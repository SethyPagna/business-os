export type SqlErrorCode =
  | 'constraint' | 'guard' | 'syntax_schema' | 'too_large' | 'busy' | 'network' | 'outcome_unknown'
  | 'quota_blocked' | 'cpu' | 'overloaded' | 'type' | 'unknown'

export interface SqlErrorInit {
  code: SqlErrorCode
  /** One meaning on every driver: repeating the call cannot change the outcome, because the statement certainly did not commit (or it is a read) and the cause is transient. So it is true only for `busy` and `network`, never for `outcome_unknown`. */
  retryable: boolean
  raw: string
  guardCode?: string
  stepIndex?: number
  cause?: unknown
  /** D1 only: what lib/db.ts `isRetryableD1Error` answers for the raw text today, kept apart from `retryable` so the old text-based retry survives the move. The libSQL driver never sets it. */
  legacyTextRetry?: boolean
}

/** `message` is the raw driver text on purpose: the text parsers that exist today keep working until each moves to `code` / `guardCode`. */
export class SqlError extends Error {
  readonly code: SqlErrorCode
  readonly retryable: boolean
  readonly raw: string
  readonly guardCode?: string
  readonly stepIndex?: number
  readonly legacyTextRetry: boolean

  constructor(init: SqlErrorInit) {
    super(init.raw, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'SqlError'
    this.code = init.code
    this.retryable = init.retryable
    this.raw = init.raw
    this.guardCode = init.guardCode
    this.stepIndex = init.stepIndex
    this.legacyTextRetry = init.legacyTextRetry === true
  }

  atStep(stepIndex: number): SqlError {
    return new SqlError({ code: this.code, retryable: this.retryable, raw: this.raw, guardCode: this.guardCode, stepIndex, cause: this.cause, legacyTextRetry: this.legacyTextRetry })
  }
}

export function isSqlError(value: unknown): value is SqlError {
  return value instanceof SqlError
}

const BAD_JSON_PATH_GUARD = /bad JSON path: ['"]\$\[([A-Za-z0-9_]+)\]['"]/i
const D1_PREFIX = /^D1_ERROR:\s*/
const SQLITE_SUFFIX = /:\s*(SQLITE_[A-Z0-9_]+)(?:\s*\(extended:\s*(SQLITE_[A-Z0-9_]+)\))?(?:\s*\[code:\s*\d+\])?\s*$/

/** The code of a `json_extract('[1]','$[code]')` abort guard, or of a `RAISE(ABORT, 'text')` trigger (the raised text), or undefined. D1 words a RAISE as `<text>: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)`; a message that carries any other extended code, or no SQLITE_CONSTRAINT at all, is never taken for a guard. */
export function guardCodeOf(message: string): string | undefined {
  const jsonPath = BAD_JSON_PATH_GUARD.exec(message)
  if (jsonPath) return jsonPath[1]
  const suffix = SQLITE_SUFFIX.exec(message)
  if (!suffix || suffix[1] !== 'SQLITE_CONSTRAINT') return undefined
  if (suffix[2] !== undefined && suffix[2] !== 'SQLITE_CONSTRAINT_TRIGGER') return undefined
  const raised = message.slice(0, suffix.index).replace(D1_PREFIX, '').trim()
  if (!raised || /constraint failed/i.test(raised)) return undefined
  return raised
}
