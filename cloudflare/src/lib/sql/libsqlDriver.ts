import { type SqlDriver, type Stmt, type StmtMeta, type StmtResult, toSqlValue } from './driver'
import { SqlError, type SqlErrorCode, guardCodeOf } from './errors'
import {
  type HranaError,
  type HranaPipelineResponse,
  type HranaPipelineResult,
  type HranaRequest,
  type HranaStmtResult,
  atomicBatchRequest,
  decodeRows,
  executeRequest,
  foreignKeysRequest,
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
  timeoutMs?: number
}

// This driver never retries: `retryable` and `code` tell lib/db.ts what it may repeat, as with the D1 driver.
const READ_SQL = /^\s*(?:select|explain)\b/i
const WITH_SQL = /^\s*with\b/i
const WRITE_WORD = /\b(?:insert|update|delete|replace)\b/i
const QUOTA_BODY = /\bblocked\b|quota|exceeded .*(?:rows|reads|writes|storage)/i
const TOO_LARGE = /too many SQL variables|variable number must be between|Expression tree is too large|statement too long|string or blob too big|too large/i
const SYNTAX_SCHEMA = /no such (?:table|column|function)|syntax error|ambiguous column|incomplete input|bad JSON path/i
const TYPE = /datatype mismatch/i
const ENGINE_PREFIX = /^\s*SQLite (?:error|failure):\s*/i

function isWrite(sql: string): boolean {
  if (READ_SQL.test(sql)) return false
  return !(WITH_SQL.test(sql) && !WRITE_WORD.test(sql))
}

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

export function createLibsqlDriver(config: LibsqlConfig): SqlDriver {
  const { authToken, location = 'unknown' } = config
  const base = config.url.replace(/^libsql:\/\//i, 'https://').replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) throw new Error('libsql url must start with libsql://, https:// or http://')
  const secrets = [authToken, config.url, base, base.replace(/^https?:\/\//i, '')].filter((secret) => secret.length > 0)
  const endpoint = `${base}/v3/pipeline`
  const servedBy = `libsql:${location}`

  const scrub = (text: string): string => secrets.reduce((clean, secret) => clean.split(secret).join('[redacted]'), text)

  const fromHrana = (error: HranaError, stepIndex?: number): SqlError => {
    const raw = scrub(error.message)
    const code = error.code ?? ''
    const guardCode = guardOf(raw, code)
    const kind = codeOf(raw, code, guardCode)
    return new SqlError({ code: kind, retryable: kind === 'busy', raw, guardCode, stepIndex })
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
    const text = scrub(body).slice(0, 300)
    if (QUOTA_BODY.test(text)) return sameFailure(new SqlError({ code: 'quota_blocked', retryable: false, raw: `libsql: the database is blocked (HTTP ${status}) ${text}`.trim() }))
    if (status === 429) return sameFailure(new SqlError({ code: 'busy', retryable: true, raw: 'libsql: too many requests (HTTP 429)' }))
    if (status === 413) return sameFailure(new SqlError({ code: 'too_large', retryable: false, raw: 'libsql: the request is too large (HTTP 413)' }))
    if (status >= 500) return dropped(`HTTP ${status}`)
    return sameFailure(new SqlError({ code: 'unknown', retryable: false, raw: `libsql: the request was refused (HTTP ${status})` }))
  }

  async function send(requests: HranaRequest[]): Promise<Sent> {
    const body = pipelineBody(requests)
    let response: Response
    try {
      response = await config.fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${authToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: config.timeoutMs === undefined ? undefined : AbortSignal.timeout(config.timeoutMs),
      })
    } catch (error) {
      return { failed: dropped(error instanceof Error ? error.name : 'fetch failed') }
    }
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

  const executeOf = (result: HranaPipelineResult): HranaStmtResult | SqlError => {
    if (result.type === 'error') return fromHrana(result.error)
    return result.response.type === 'execute' ? result.response.result : new SqlError({ code: 'unknown', retryable: false, raw: 'libsql: an execute request got another kind of answer' })
  }

  const encode = (one: Stmt): HranaRequest => executeRequest(one.sql, one.args.map(toSqlValue))

  return {
    kind: 'libsql',
    async independent(stmts) {
      const out: Array<StmtResult | SqlError> = new Array(stmts.length)
      const sendable: number[] = []
      const requests: HranaRequest[] = [foreignKeysRequest()]
      stmts.forEach((one, index) => {
        try {
          requests.push(encode(one))
          sendable.push(index)
        } catch (error) {
          out[index] = error instanceof SqlError ? error : new SqlError({ code: 'type', retryable: false, raw: scrub(String(error)) })
        }
      })
      if (sendable.length === 0) return out
      const sent = await send(requests)
      if ('failed' in sent) {
        for (const index of sendable) out[index] = isWrite(stmts[index].sql) ? sent.failed.forWrite : sent.failed.forRead
        return out
      }
      const prelude = executeOf(sent.ok.results[0])
      sendable.forEach((index, position) => {
        if (prelude instanceof SqlError) {
          out[index] = prelude
          return
        }
        const one = executeOf(sent.ok.results[position + 1])
        if (one instanceof SqlError) {
          out[index] = one
          return
        }
        try {
          out[index] = toResult(one)
        } catch {
          out[index] = undecodable(isWrite(stmts[index].sql))
        }
      })
      return out
    },

    async atomic(stmts) {
      if (stmts.length === 0) return []
      const encoded = stmts.map((one, index) => {
        try {
          return { sql: one.sql, args: one.args.map(toSqlValue) }
        } catch (error) {
          throw (error instanceof SqlError ? error : new SqlError({ code: 'type', retryable: false, raw: scrub(String(error)) })).atStep(index)
        }
      })
      const writes = stmts.some((one) => isWrite(one.sql))
      const sent = await send([foreignKeysRequest(), atomicBatchRequest(encoded)])
      if ('failed' in sent) throw writes ? sent.failed.forWrite : sent.failed.forRead
      const prelude = executeOf(sent.ok.results[0])
      if (prelude instanceof SqlError) throw prelude
      const batchAnswer = sent.ok.results[1]
      if (batchAnswer.type === 'error') throw fromHrana(batchAnswer.error)
      if (batchAnswer.response.type !== 'batch') throw new SqlError({ code: 'unknown', retryable: false, raw: 'libsql: a batch request got another kind of answer' })
      const { step_results: stepResults, step_errors: stepErrors } = batchAnswer.response.result
      const count = stmts.length
      if (stepResults.length !== count + 3) throw undecodable(writes)
      for (let step = 0; step <= count + 1; step += 1) {
        const failure = stepErrors[step]
        if (failure) throw fromHrana(failure, step >= 1 && step <= count ? step - 1 : undefined)
      }
      try {
        return stepResults.slice(1, count + 1).map((result) => toResult(result as HranaStmtResult))
      } catch {
        throw undecodable(writes)
      }
    },
  }
}
