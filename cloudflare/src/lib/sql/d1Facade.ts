import { type SqlDriver, type Stmt, type StmtResult, isWriteSql, toSqlValue } from './driver'
import { SqlError } from './errors'

// The D1Database surface the Worker uses (prepare/bind/first/all/run, batch), answered by a SqlDriver, so no call site changes
// when the database does. `exec`, `raw`, `dump` and `withSession` have no caller in src and are refused.

const QUOTED = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\r\n]*|\/\*[\s\S]*?\*\//g

/** Read-only only when nothing about the text says otherwise: anything unrecognised, and a second statement after `;`, is a write. */
export function isReadOnlySql(sql: string): boolean {
  return !isWriteSql(sql) && !/;\s*\S/.test(sql.replace(QUOTED, ' '))
}

/** D1 returns a blob as a number array. */
function d1Rows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  for (const row of rows) {
    for (const key in row) {
      const value = row[key]
      if (value instanceof Uint8Array) row[key] = Array.from(value)
    }
  }
  return rows
}

function d1Result({ rows, meta }: StmtResult): D1Result<Record<string, unknown>> {
  return {
    success: true,
    results: d1Rows(rows as Array<Record<string, unknown>>),
    meta: {
      changes: meta.changes,
      last_row_id: meta.lastRowId ?? 0,
      rows_read: meta.rowsRead ?? 0,
      rows_written: meta.rowsWritten ?? 0,
      duration: meta.durationMs ?? 0,
      served_by_region: 'libsql',
      served_by_primary: true,
      changed_db: meta.changes > 0,
      size_after: 0,
    },
  } as D1Result<Record<string, unknown>>
}

/** A write whose answer was lost is reported to the running request (lostAnswers.ts). */
function noteLost<T>(error: T): T {
  if ((error as { code?: unknown } | null)?.code === 'outcome_unknown') (globalThis as unknown as Record<symbol, (() => void) | undefined>)[Symbol.for('business-os.lost-answer.v1')]?.()
  return error
}

// D1 queues writers; here a second writer is told "busy", which proves nothing ran, so it waits its turn (about 1.5 seconds).
const BUSY_WAITS_MS = [50, 100, 200, 400, 800]
const isBusy = (error: unknown): boolean => error instanceof SqlError && error.code === 'busy' && error.retryable

async function waitingTurn<T>(run: () => Promise<T>, busy: (result: T) => boolean): Promise<T> {
  for (let turn = 0; ; turn += 1) {
    const last = turn >= BUSY_WAITS_MS.length
    try {
      const result = await run()
      if (last || !busy(result)) return result
    } catch (error) {
      if (last || !isBusy(error)) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, BUSY_WAITS_MS[turn]))
  }
}

const unsupported = (name: string) => (): never => {
  throw new Error(`The database method ${name} is not supported on this backend`)
}

export function createD1Facade(driver: SqlDriver): D1Database {
  // D1's fields are numbers, so an unreported count reads 0; said once, or the usage figures would look like no use.
  let saidNoCounts = false
  const result = (outcome: StmtResult) => {
    if (!saidNoCounts && (outcome.meta.rowsRead === null || outcome.meta.rowsWritten === null)) {
      saidNoCounts = true
      console.warn('[database] the server reported no row counts; the usage figures are incomplete')
    }
    return d1Result(outcome)
  }
  const statement = (sql: string, args: Stmt['args']) => {
    const one: Stmt = { sql, args }
    const execute = async (): Promise<D1Result<Record<string, unknown>>> => {
      const [outcome] = await waitingTurn(() => driver.independent([one]), ([first]) => isBusy(first))
      if (outcome instanceof SqlError) throw noteLost(outcome)
      return result(outcome)
    }
    return {
      facadeStatement: one,
      bind: (...values: unknown[]) => statement(sql, values.map(toSqlValue)),
      all: execute,
      run: execute,
      async first(column?: string) {
        const row = (await execute()).results[0]
        if (!row) return null
        return column === undefined ? row : (row[column] ?? null)
      },
      raw: unsupported('raw'),
    }
  }
  return {
    prepare: (sql: string) => statement(sql, []),
    async batch(statements: D1PreparedStatement[]) {
      const stmts = statements.map((item) => (item as unknown as { facadeStatement: Stmt }).facadeStatement)
      const options = { readOnly: stmts.every((one) => isReadOnlySql(one.sql)) }
      const out = await waitingTurn(() => driver.atomic(stmts, options), () => false).catch((error) => { throw noteLost(error) })
      return out.map(result)
    },
    exec: unsupported('exec'),
    dump: unsupported('dump'),
    withSession: unsupported('withSession'),
  } as unknown as D1Database
}

/** A database that refuses every use with `error`, for a deployment whose database settings are unusable. */
export function createRefusingD1(error: () => Error): D1Database {
  const refuse = (): never => {
    throw error()
  }
  return { prepare: refuse, batch: async () => refuse(), exec: async () => refuse(), dump: async () => refuse(), withSession: refuse } as unknown as D1Database
}
