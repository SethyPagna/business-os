import type { SqlValue } from './driver'

// Hrana over HTTP: POST <base>/v3/pipeline (or /v2/pipeline; the shapes used here are the same in both). Shapes follow the Hrana 3 spec (sqld docs/HRANA_3_SPEC.md).

export type HranaValue =
  | { type: 'null' }
  | { type: 'integer'; value: string }
  | { type: 'float'; value: number }
  | { type: 'text'; value: string }
  | { type: 'blob'; base64: string }

export interface HranaStmt {
  sql: string
  args: HranaValue[]
  want_rows: boolean
}

export type HranaCond =
  | { type: 'ok'; step: number }
  | { type: 'error'; step: number }
  | { type: 'not'; cond: HranaCond }
  | { type: 'and'; conds: HranaCond[] }
  | { type: 'or'; conds: HranaCond[] }
  | { type: 'is_autocommit' }

export interface HranaBatchStep {
  stmt: HranaStmt
  condition?: HranaCond
}

export type HranaRequest =
  | { type: 'execute'; stmt: HranaStmt }
  | { type: 'batch'; batch: { steps: HranaBatchStep[] } }
  | { type: 'close' }

export interface HranaPipelineRequest {
  baton: string | null
  requests: HranaRequest[]
}

export interface HranaCol {
  name?: string | null
  decltype?: string | null
}

export interface HranaStmtResult {
  cols: HranaCol[]
  rows: HranaValue[][]
  affected_row_count: number
  last_insert_rowid?: string | null
  rows_read?: number
  rows_written?: number
  query_duration_ms?: number
}

export interface HranaError {
  message: string
  code?: string | null
}

export interface HranaBatchResult {
  step_results: Array<HranaStmtResult | null>
  step_errors: Array<HranaError | null>
}

export type HranaResponse =
  | { type: 'execute'; result: HranaStmtResult }
  | { type: 'batch'; result: HranaBatchResult }
  | { type: 'close' }

export type HranaPipelineResult = { type: 'ok'; response: HranaResponse } | { type: 'error'; error: HranaError }

export interface HranaPipelineResponse {
  baton: string | null
  base_url?: string | null
  results: HranaPipelineResult[]
}

// A JS number is an integer to SQLite when it is integral and inside int64, as D1 binds it; 2^63 itself is already a float.
const INT64_LIMIT = 2 ** 63

const BASE64_CHUNK = 0x6000

export function bytesToBase64(bytes: Uint8Array): string {
  let text = ''
  for (let start = 0; start < bytes.length; start += BASE64_CHUNK) {
    text += String.fromCharCode(...bytes.subarray(start, start + BASE64_CHUNK))
  }
  return btoa(text)
}

/** Accepts padded and unpadded base64, because the spec sends blobs without padding. */
export function base64ToBytes(base64: string): Uint8Array {
  const text = atob(base64)
  const bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i)
  return bytes
}

export function encodeValue(value: SqlValue): HranaValue {
  if (value === null) return { type: 'null' }
  switch (typeof value) {
    case 'string':
      return { type: 'text', value }
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('SQL_TYPE_ERROR: a non-finite number cannot be bound')
      return Number.isInteger(value) && value >= -INT64_LIMIT && value < INT64_LIMIT
        ? { type: 'integer', value: BigInt(value).toString() }
        : { type: 'float', value }
    default:
      if (value instanceof Uint8Array) return { type: 'blob', base64: bytesToBase64(value) }
      throw new TypeError(`SQL_TYPE_ERROR: a ${Object.prototype.toString.call(value)} cannot be bound`)
  }
}

/** Integers become numbers as D1 returns them, so a value above 2^53 reads back rounded exactly as on D1; blobs become Uint8Array. */
export function decodeValue(value: HranaValue): unknown {
  switch (value.type) {
    case 'null':
      return null
    case 'integer':
      return Number(value.value)
    case 'float':
    case 'text':
      return value.value
    case 'blob':
      return base64ToBytes(value.base64)
  }
}

/** One object per row; with a repeated column name the last one wins, the rule D1 has. */
export function decodeRows(result: HranaStmtResult): Array<Record<string, unknown>> {
  const names = result.cols.map((col) => col.name ?? '')
  const width = names.length
  const source = result.rows
  const out = new Array<Record<string, unknown>>(source.length)
  for (let r = 0; r < source.length; r += 1) {
    const row = source[r]
    const object: Record<string, unknown> = {}
    for (let c = 0; c < width; c += 1) object[names[c]] = decodeValue(row[c])
    out[r] = object
  }
  return out
}

function hranaStmt(sql: string, args: readonly SqlValue[]): HranaStmt {
  return { sql, args: args.map(encodeValue), want_rows: true }
}

const FOREIGN_KEYS_ON = 'PRAGMA foreign_keys=ON'

type EncodedStmt = { sql: string; args: readonly SqlValue[] }

const step = (sql: string, args: readonly SqlValue[], condition?: HranaCond): HranaBatchStep => (condition ? { stmt: hranaStmt(sql, args), condition } : { stmt: hranaStmt(sql, args) })

/** Step 0 of every batch is PRAGMA foreign_keys=ON and every later step runs only if it succeeded: a refused pragma leaves the whole batch unrun. The copy loader switches them OFF instead, because it loads rows before their parents. */
const pragmaFirst = (foreignKeys: boolean): HranaBatchStep => step(foreignKeys ? FOREIGN_KEYS_ON : 'PRAGMA foreign_keys=OFF', [])
const pragmaDone: HranaCond = { type: 'ok', step: 0 }

/** Where the first caller statement sits in the step list of each batch kind. */
export const INDEPENDENT_FIRST_STATEMENT = 1
export const ATOMIC_FIRST_STATEMENT = 2

/** No transaction: step 0 is the pragma, step i is statement i-1, each conditioned only on the pragma, so one failure leaves the others alone. */
export function independentBatchRequest(stmts: ReadonlyArray<EncodedStmt>, foreignKeys = true): HranaRequest {
  return { type: 'batch', batch: { steps: [pragmaFirst(foreignKeys), ...stmts.map((one) => step(one.sql, one.args, pragmaDone))] } }
}

/** Step 0 pragma, step 1 BEGIN IMMEDIATE (BEGIN DEFERRED when `readOnly`: no write lock), step i+2 is statement i, each conditioned on the step before it, COMMIT on the last, and ROLLBACK when BEGIN ran and COMMIT did not succeed. */
export function atomicBatchRequest(stmts: ReadonlyArray<EncodedStmt>, readOnly = false, foreignKeys = true): HranaRequest {
  const count = stmts.length
  const begin = 1
  const commit = count + 2
  const steps: HranaBatchStep[] = [pragmaFirst(foreignKeys), step(readOnly ? 'BEGIN DEFERRED' : 'BEGIN IMMEDIATE', [], pragmaDone)]
  stmts.forEach((one, index) => steps.push(step(one.sql, one.args, { type: 'ok', step: begin + index })))
  steps.push(step('COMMIT', [], { type: 'ok', step: commit - 1 }))
  steps.push(step('ROLLBACK', [], { type: 'and', conds: [{ type: 'ok', step: begin }, { type: 'not', cond: { type: 'ok', step: commit } }] }))
  return { type: 'batch', batch: { steps } }
}

/** One transaction holding several writes, each inside its own savepoint, so a refused one is undone alone. A savepoint opens,
 * and the COMMIT runs, only once the write before is settled (released, or rolled back to its savepoint): after an error that
 * undoes the whole transaction, a SAVEPOINT would otherwise start and commit a transaction of its own.
 * Write k takes its statements + 4 steps: SAVEPOINT, the statements, RELEASE, ROLLBACK TO, RELEASE. `starts` is where each begins. */
export function groupedBatchRequest(writes: ReadonlyArray<ReadonlyArray<EncodedStmt>>, foreignKeys = true): { request: HranaRequest; starts: number[] } {
  const steps: HranaBatchStep[] = [pragmaFirst(foreignKeys), step('BEGIN IMMEDIATE', [], pragmaDone)]
  const ok = (at: number): HranaCond => ({ type: 'ok', step: at })
  let settled: HranaCond = ok(1)
  const starts = writes.map((stmts, index) => {
    const start = steps.length
    const name = `w${index}`
    steps.push(step(`SAVEPOINT ${name}`, [], settled))
    stmts.forEach((one, at) => steps.push(step(one.sql, one.args, ok(start + at))))
    const release = start + stmts.length + 1
    steps.push(step(`RELEASE ${name}`, [], ok(release - 1)))
    steps.push(step(`ROLLBACK TO ${name}`, [], { type: 'and', conds: [ok(start), { type: 'not', cond: ok(release) }] }))
    steps.push(step(`RELEASE ${name}`, [], ok(release + 1)))
    settled = { type: 'or', conds: [ok(release), ok(release + 1)] }
    return start
  })
  const commit = steps.length
  steps.push(step('COMMIT', [], settled))
  steps.push(step('ROLLBACK', [], { type: 'and', conds: [ok(1), { type: 'not', cond: ok(commit) }] }))
  return { request: { type: 'batch', batch: { steps } }, starts }
}

export function pipelineBody(requests: HranaRequest[]): HranaPipelineRequest {
  return { baton: null, requests: [...requests, { type: 'close' }] }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function validStmtResult(value: unknown): value is HranaStmtResult {
  return isObject(value) && Array.isArray(value.cols) && Array.isArray(value.rows) && typeof value.affected_row_count === 'number'
}

function validError(value: unknown): value is HranaError {
  return isObject(value) && typeof value.message === 'string'
}

/** Null when the body is not a pipeline response shaped as the spec says (the caller cannot know what ran). */
export function parsePipelineResponse(body: unknown): HranaPipelineResponse | null {
  if (!isObject(body) || !Array.isArray(body.results)) return null
  for (const result of body.results) {
    if (!isObject(result)) return null
    if (result.type === 'error') {
      if (!validError(result.error)) return null
      continue
    }
    if (result.type !== 'ok' || !isObject(result.response)) return null
    const response = result.response
    if (response.type === 'execute') {
      if (!validStmtResult(response.result)) return null
    } else if (response.type === 'batch') {
      const batch = response.result
      if (!isObject(batch) || !Array.isArray(batch.step_results) || !Array.isArray(batch.step_errors) || batch.step_results.length !== batch.step_errors.length) return null
      for (const stepResult of batch.step_results) if (stepResult !== null && !validStmtResult(stepResult)) return null
      for (const stepError of batch.step_errors) if (stepError !== null && !validError(stepError)) return null
    } else if (response.type !== 'close') {
      return null
    }
  }
  return body as unknown as HranaPipelineResponse
}
