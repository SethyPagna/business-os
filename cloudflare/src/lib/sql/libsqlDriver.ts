import { type AtomicOptions, type SqlDriver, type SqlValue, type Stmt, type StmtMeta, type StmtResult, isWriteSql, toSqlValue } from './driver'
import { SqlError, type SqlErrorCode, guardCodeOf } from './errors'
import {
  ATOMIC_FIRST_STATEMENT,
  INDEPENDENT_FIRST_STATEMENT,
  type HranaBatchResult,
  type HranaError,
  type HranaPipelineResponse,
  type HranaPipelineResult,
  type HranaRequest,
  type HranaStmtResult,
  atomicBatchRequest,
  decodeRows,
  groupedBatchRequest,
  independentBatchRequest,
  parsePipelineResponse,
  pipelineBody,
} from './hrana'

export interface LibsqlConfig {
  /** `libsql://`, `https://` or `http://` base of the database; never copied into an error. */
  url: string
  /** Never copied into an error, a log line or a thrown object. */
  authToken: string
  /** Injected so a test can stand in for Turso; the global is never used. */
  fetch: typeof fetch
  /** Only names `servedBy`. */
  location?: string
  /** How long one request may take before it is given up as dropped. Default `LIBSQL_DEFAULT_TIMEOUT_MS`; a request that ran out of time is `outcome_unknown` for a write and a retryable `network` error for a read. */
  timeoutMs?: number
  /** Which pipeline endpoint to call. Default `v3`; `v2` is the documented fallback. */
  protocol?: 'v2' | 'v3'
}

/** Ten seconds: far above a Singapore round trip plus the largest chunked write the app sends, and well under the Worker's own request budget, so a hung connection is cut off instead of holding the request. */
export const LIBSQL_DEFAULT_TIMEOUT_MS = 10_000

// This driver never retries: `retryable` (true only for `busy` and `network`: the statement certainly did not commit, or it is a read) and `code` tell the caller what it may repeat.
// The text it writes itself stays neutral: it never contains a word the app's text checks act on (network, timeout, reset, busy, ...); the kind carries the meaning.
// Text that comes from the server passes through (scrubbed), because the guard parsers need it. It is marked with SERVER_TEXT_MARK, which
// is how databaseText.ts keeps it out of answers whatever its wording. This driver never sets `legacyTextRetry`.
const SERVER_TEXT_MARK = 'libsql: '
const QUOTA_BODY = /\bblocked\b|quota|exceeded .*(?:rows|reads|writes|storage)/i
const TOO_LARGE = /too many SQL variables|variable number must be between|Expression tree is too large|statement too long|string or blob too big|too large/i
const SYNTAX_SCHEMA = /no such (?:table|column|function)|syntax error|ambiguous column|incomplete input|bad JSON path/i
const TYPE = /datatype mismatch/i
const ENGINE_PREFIX = /^\s*SQLite (?:error|failure):\s*/i

// The statement itself was refused. Busy, locked, I/O, full and internal failures are not here: the server can give them while its own
// commit is still waiting, and the write can land.
const REJECTED_CODE = /^SQLITE_(?:ERROR|CONSTRAINT|MISMATCH|TOOBIG|RANGE|AUTH)(?:_[A-Z]+)?$/
// A write sent alone commits by itself and nothing can prove it did not; inside a transaction the ROLLBACK can. PRAGMAs stay outside one.
const commitsAlone = (sql: string): boolean => isWriteSql(sql) && !/^\s*pragma\b/i.test(sql)

function raisedText(message: string): string {
  return message.replace(ENGINE_PREFIX, '').replace(/^[`'"]+|[`'"]+$/g, '').trim()
}

/** The guard a statement raised: a `json_extract('[1]','$[code]')` path guard, or a `RAISE(ABORT, 'code')` trigger. libSQL gives the extended code in `code`; a bare SQLITE_CONSTRAINT with a message that is not "... constraint failed" is read as a RAISE too. */
function guardOf(message: string, code: string): string | undefined {
  const path = guardCodeOf(message)
  if (path !== undefined) return path
  if (code !== 'SQLITE_CONSTRAINT_TRIGGER' && code !== 'SQLITE_CONSTRAINT') return undefined
  const raised = raisedText(message)
  if (!raised || /constraint failed/i.test(raised)) return undefined
  return raised
}

function codeOf(message: string, code: string, guardCode: string | undefined): SqlErrorCode {
  if (code === 'BLOCKED' || (!code.startsWith('SQLITE_') && QUOTA_BODY.test(message))) return 'quota_blocked'
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || /database is (?:locked|busy)/i.test(message)) return 'busy'
  if (guardCode !== undefined) return 'guard'
  if (TOO_LARGE.test(message)) return 'too_large'
  if (code.startsWith('SQLITE_CONSTRAINT') || /constraint failed/i.test(message)) return 'constraint'
  if (SYNTAX_SCHEMA.test(message)) return 'syntax_schema'
  if (TYPE.test(message)) return 'type'
  return 'unknown'
}

interface Failure {
  /** What a statement that may have changed data sees: after the request left, nothing is known. */
  forWrite: SqlError
  forRead: SqlError
}

const sameFailure = (error: SqlError): Failure => ({ forWrite: error, forRead: error })

type Sent = { ok: HranaPipelineResponse } | { failed: Failure }

export interface AtomicBatch {
  stmts: Stmt[]
  options?: AtomicOptions
}

// Turso ends a transaction after 5 s, and other tills wait meanwhile.
const MAX_STATEMENTS_TOGETHER = 150

interface Held {
  index: number
  encoded: Array<{ sql: string; args: SqlValue[] }>
  writes: boolean
  options: AtomicOptions | undefined
}

/** A libSQL driver can also save several writes in one request and transaction (lib/sql/coalesce.ts, inside a route's write scope only). */
export type LibsqlDriver = SqlDriver & { atomicEach(batches: AtomicBatch[]): Promise<Array<StmtResult[] | SqlError>> }

export function createLibsqlDriver(config: LibsqlConfig): LibsqlDriver {
  return connect(config, true)
}

/** For the database copy tool only: foreign keys are OFF, so rows can arrive before their parents. No app path may call it (scripts/test-sql-libsql-contract-pure.cjs sweeps). */
export function createLibsqlLoader(config: LibsqlConfig): SqlDriver {
  return connect(config, false)
}

function connect(config: LibsqlConfig, foreignKeys: boolean): LibsqlDriver {
  const { authToken, location = 'unknown', timeoutMs = LIBSQL_DEFAULT_TIMEOUT_MS, protocol = 'v3' } = config
  if (protocol !== 'v2' && protocol !== 'v3') throw new Error('libsql protocol must be v2 or v3')
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('libsql timeoutMs must be a positive number of milliseconds')
  const doFetch = config.fetch
  const base = config.url.replace(/^libsql:\/\//i, 'https://').replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) throw new Error('libsql url must start with libsql://, https:// or http://')
  const secrets = [authToken, config.url, base, base.replace(/^https?:\/\//i, '')].filter((secret) => secret.length > 0)
  const endpoint = `${base}/${protocol}/pipeline`
  const servedBy = `libsql:${location}`

  const scrub = (text: string): string => secrets.reduce((clean, secret) => clean.split(secret).join('[redacted]'), text)

  const fromHrana = (error: HranaError, stepIndex?: number): SqlError => {
    const raw = scrub(error.message)
    const code = error.code ?? ''
    const guardCode = guardOf(raw, code)
    const kind = codeOf(raw, code, guardCode)
    return new SqlError({ code: kind, retryable: kind === 'busy', raw: `${SERVER_TEXT_MARK}${raw}`, guardCode, stepIndex })
  }

  const dropped = (detail: string): Failure => ({
    forWrite: new SqlError({ code: 'outcome_unknown', retryable: false, raw: `libsql: the request was sent and no usable answer came back (${scrub(detail)}); the write may or may not have happened` }),
    forRead: new SqlError({ code: 'network', retryable: true, raw: `libsql: no usable answer came back (${scrub(detail)})` }),
  })

  const undecodable = (write: boolean): SqlError => {
    const failure = dropped('the answer could not be read')
    return write ? failure.forWrite : failure.forRead
  }

  const refused = (status: number, body: string): Failure => {
    // A timed-out request or a server failure may arrive after the write ran, whatever its page says.
    if (status >= 500 || status === 408 || status === 499) return dropped(`HTTP ${status}`)
    const text = scrub(body).slice(0, 300)
    if (QUOTA_BODY.test(text)) return sameFailure(new SqlError({ code: 'quota_blocked', retryable: false, raw: `libsql: the database is blocked (HTTP ${status}) ${text}`.trim() }))
    if (status === 429) return sameFailure(new SqlError({ code: 'busy', retryable: true, raw: 'libsql: the database refused the request for now (HTTP 429)' }))
    if (status === 413) return sameFailure(new SqlError({ code: 'too_large', retryable: false, raw: 'libsql: the request is too large (HTTP 413)' }))
    return sameFailure(new SqlError({ code: 'unknown', retryable: false, raw: `libsql: the request was refused (HTTP ${status})` }))
  }

  // Only a rejected statement or a quota block says a failed write did not run.
  const answered = (error: HranaError, write: boolean): SqlError => {
    const code = error.code ?? ''
    if (!write || code === 'BLOCKED' || REJECTED_CODE.test(code)) return fromHrana(error)
    return dropped('the server reported an error without saying whether the statement ran').forWrite
  }

  async function send(requests: HranaRequest[], limitMs = timeoutMs): Promise<Sent> {
    const body = pipelineBody(requests)
    let response: Response
    try {
      response = await doFetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${authToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(timeoutMs, limitMs)))),
        // Never carry the body to a host that was not checked.
        redirect: 'manual',
      })
    } catch (error) {
      return { failed: dropped(error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'the wait limit passed' : 'the connection could not be completed') }
    }
    // The server saw the body before it redirected, so a redirect does not prove nothing ran.
    if (response.status >= 300 && response.status < 400) return { failed: dropped('the server redirected the request') }
    if (!response.ok) {
      const text = await response.text().then((value) => value, () => '')
      return { failed: refused(response.status, text) }
    }
    let parsed: HranaPipelineResponse | null
    try {
      parsed = parsePipelineResponse(await response.json())
    } catch {
      return { failed: dropped('the answer was not JSON') }
    }
    if (parsed === null || parsed.results.length !== body.requests.length) return { failed: dropped('the answer was not a pipeline response') }
    return { ok: parsed }
  }

  const meta = (result: HranaStmtResult): StmtMeta => ({
    rowsRead: typeof result.rows_read === 'number' ? result.rows_read : null,
    rowsWritten: typeof result.rows_written === 'number' ? result.rows_written : null,
    durationMs: typeof result.query_duration_ms === 'number' ? result.query_duration_ms : null,
    changes: result.affected_row_count,
    changesCountTriggers: false,
    lastRowId: result.last_insert_rowid === undefined || result.last_insert_rowid === null ? null : Number(result.last_insert_rowid),
    servedBy,
  })

  const toResult = (result: HranaStmtResult): StmtResult => ({ rows: decodeRows(result), meta: meta(result) })

  const batchOf = (answer: HranaPipelineResult, write: boolean): HranaBatchResult | SqlError => {
    if (answer.type === 'error') return answered(answer.error, write)
    return answer.response.type === 'batch' ? answer.response.result : undecodable(write)
  }

  /** The foreign-key pragma is step 0 and gates every other step, so a refusal means nothing ran: a definite failure. */
  const pragmaFailure = (batch: HranaBatchResult): SqlError | null => {
    if (batch.step_errors[0]) return fromHrana(batch.step_errors[0])
    return batch.step_results[0] === null ? new SqlError({ code: 'unknown', retryable: false, raw: 'libsql: the foreign key step did not run, so no statement ran' }) : null
  }

  const refusal = (error: unknown): SqlError => (error instanceof SqlError ? error : new SqlError({ code: 'type', retryable: false, raw: scrub(String(error)) }))

  const driver: SqlDriver = {
    kind: 'libsql',
    async independent(stmts, options) {
      if (stmts.length === 1 && commitsAlone(stmts[0].sql)) {
        try {
          return await driver.atomic(stmts, options)
        } catch (error) {
          if (error instanceof SqlError) return [error]
          throw error
        }
      }
      const out: Array<StmtResult | SqlError> = new Array(stmts.length)
      const sendable: number[] = []
      const encoded: Array<{ sql: string; args: SqlValue[] }> = []
      stmts.forEach((one, index) => {
        try {
          encoded.push({ sql: one.sql, args: one.args.map(toSqlValue) })
          sendable.push(index)
        } catch (error) {
          out[index] = refusal(error)
        }
      })
      if (sendable.length === 0) return out
      const failAll = (failure: (index: number) => SqlError) => {
        for (const index of sendable) out[index] = failure(index)
        return out
      }
      const sent = await send([independentBatchRequest(encoded, foreignKeys)], options?.timeoutMs)
      if ('failed' in sent) return failAll((index) => (isWriteSql(stmts[index].sql) ? sent.failed.forWrite : sent.failed.forRead))
      const first = sent.ok.results[0]
      const answer = batchOf(first, false)
      if (answer instanceof SqlError) return failAll((index) => batchOf(first, isWriteSql(stmts[index].sql)) as SqlError)
      if (answer.step_results.length !== sendable.length + INDEPENDENT_FIRST_STATEMENT) return failAll((index) => undecodable(isWriteSql(stmts[index].sql)))
      const prelude = pragmaFailure(answer)
      if (prelude) return failAll(() => prelude)
      sendable.forEach((index, position) => {
        const slot = INDEPENDENT_FIRST_STATEMENT + position
        const failure = answer.step_errors[slot]
        if (failure) {
          out[index] = answered(failure, isWriteSql(stmts[index].sql))
          return
        }
        try {
          out[index] = toResult(answer.step_results[slot] as HranaStmtResult)
        } catch {
          out[index] = undecodable(isWriteSql(stmts[index].sql))
        }
      })
      return out
    },

    async atomic(stmts, options) {
      const [out] = await atomicEach([{ stmts, options }])
      if (out instanceof SqlError) throw out
      return out
    },
  }

  // Several writes in the order given, as few transactions as the size limit allows, one request each; inside a shared
  // transaction every write has its own savepoint, so one that is refused does not touch the others. A request without an
  // answer leaves every write in it unknown; nothing is sent again.
  async function atomicEach(batches: AtomicBatch[]): Promise<Array<StmtResult[] | SqlError>> {
    const out: Array<StmtResult[] | SqlError> = new Array(batches.length)
    const sendable: Held[] = []
    batches.forEach(({ stmts, options }, index) => {
      if (stmts.length === 0) {
        out[index] = []
        return
      }
      try {
        const encoded = stmts.map((one, step) => {
          try {
            return { sql: one.sql, args: one.args.map(toSqlValue) }
          } catch (error) {
            throw refusal(error).atStep(step)
          }
        })
        sendable.push({ index, encoded, writes: stmts.some((one) => isWriteSql(one.sql)), options })
      } catch (error) {
        out[index] = error as SqlError
      }
    })
    for (let from = 0; from < sendable.length;) {
      let to = from + 1
      let size = sendable[from].encoded.length
      while (to < sendable.length && size + sendable[to].encoded.length <= MAX_STATEMENTS_TOGETHER) size += sendable[to++].encoded.length
      await transaction(sendable.slice(from, to), out)
      from = to
    }
    return out
  }

  // One request, one transaction. A write alone is sent without a savepoint.
  async function transaction(held: Held[], out: Array<StmtResult[] | SqlError>): Promise<void> {
    const grouped = held.length > 1 ? groupedBatchRequest(held.map((one) => one.encoded), foreignKeys) : undefined
    const request = grouped?.request ?? atomicBatchRequest(held[0].encoded, held[0].options?.readOnly === true, foreignKeys)
    // Every caller's limit holds, so the shortest one does.
    const limits = held.map((one) => one.options?.timeoutMs).filter((limit): limit is number => limit !== undefined)
    const sent = await send([request], limits.length ? Math.min(...limits) : undefined)
    if ('failed' in sent) {
      for (const { index, writes } of held) out[index] = writes ? sent.failed.forWrite : sent.failed.forRead
      return
    }
    const attempt = (index: number, read: () => StmtResult[]) => {
      try {
        out[index] = read()
      } catch (error) {
        out[index] = error as SqlError
      }
    }
    const result = sent.ok.results[0]
    if (grouped) each(result, held, grouped.starts, attempt)
    else attempt(held[0].index, () => committed(result, held[0].encoded.length, held[0].writes))
  }

  const nothingSaved = () => new SqlError({ code: 'unknown', retryable: false, raw: 'libsql: the server skipped the commit step; the batch was rolled back and nothing was saved' })
  const rows = (results: Array<HranaStmtResult | null>, writes: boolean): StmtResult[] => {
    try {
      return results.map((result) => toResult(result as HranaStmtResult))
    } catch {
      throw undecodable(writes)
    }
  }

  // What each write of a shared transaction is told (the steps: groupedBatchRequest, hrana.ts).
  function each(result: HranaPipelineResult, held: Held[], starts: number[], attempt: (index: number, read: () => StmtResult[]) => void): void {
    const all = (error: () => SqlError) => held.forEach(({ index }) => attempt(index, () => { throw error() }))
    const answer = batchOf(result, true)
    if (answer instanceof SqlError) return all(() => answer)
    const { step_results: stepResults, step_errors: stepErrors } = answer
    const commit = held.reduce((sum, one) => sum + one.encoded.length + 4, ATOMIC_FIRST_STATEMENT)
    if (stepResults.length !== commit + 2) return all(() => undecodable(true))
    const prelude = pragmaFailure(answer)
    if (prelude) return all(() => prelude)
    const begin = stepErrors[1]
    if (begin) return all(() => fromHrana(begin))
    const committedAll = stepResults[commit] !== null && !stepErrors[commit]
    const rolledBack = stepResults[commit + 1] !== null && stepErrors[commit + 1] === null
    const settled = held.every(({ encoded }, position) => {
      const release = starts[position] + encoded.length + 1
      return stepResults[release] !== null || stepResults[release + 1] !== null
    })
    // A COMMIT that failed, or was skipped with every write settled, and left nothing to roll back may have committed.
    if (!committedAll && !rolledBack && (stepErrors[commit] || settled)) return all(() => undecodable(true))
    held.forEach(({ index, encoded, writes }, position) => attempt(index, () => {
      const start = starts[position]
      const release = start + encoded.length + 1
      for (let slot = start; slot <= release; slot += 1) {
        const failure = stepErrors[slot]
        if (failure) throw fromHrana(failure, slot > start && slot < release ? slot - start - 1 : undefined)
      }
      if (!committedAll || stepResults[release] === null) throw nothingSaved()
      return rows(stepResults.slice(start + 1, release), writes)
    }))
  }

  function committed(result: HranaPipelineResult, count: number, writes: boolean): StmtResult[] {
    const answer = batchOf(result, writes)
    if (answer instanceof SqlError) throw answer
    const { step_results: stepResults, step_errors: stepErrors } = answer
    const commit = ATOMIC_FIRST_STATEMENT + count
    if (stepResults.length !== count + 4) throw undecodable(writes)
    const prelude = pragmaFailure(answer)
    if (prelude) throw prelude
    const rolledBack = stepResults[commit + 1] !== null && stepErrors[commit + 1] === null
    for (let slot = 1; slot <= commit; slot += 1) {
      const failure = stepErrors[slot]
      if (!failure) continue
      // A failed COMMIT that left no transaction to roll back may have committed.
      if (slot === commit && !rolledBack) throw undecodable(writes)
      throw fromHrana(failure, slot >= ATOMIC_FIRST_STATEMENT && slot < commit ? slot - ATOMIC_FIRST_STATEMENT : undefined)
    }
    if (stepResults[commit] === null) {
      throw rolledBack ? nothingSaved() : undecodable(writes)
    }
    try {
      return stepResults.slice(ATOMIC_FIRST_STATEMENT, commit).map((result) => toResult(result as HranaStmtResult))
    } catch {
      throw undecodable(writes)
    }
  }

  return Object.assign(driver, { atomicEach })
}
