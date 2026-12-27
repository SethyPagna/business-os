'use strict'
// What the release kit and the ops tasks use when the checked-out config says the database is on Turso (DB_BACKEND = "libsql"
// in [vars]). Nothing here prints; no error carries the address, a token or a value from the database.
//
// Secrets, from the environment: TURSO_DB_URL; TURSO_CHECK_TOKEN, a read-only key, used for every read; TURSO_MIGRATE_TOKEN,
// which may write, used for a write batch and for database updates. Not yet tried against a real Turso.

const fs = require('fs')
const path = require('path')

const MAIN_DATABASE = 'business-os'
const CONFIGS = ['wrangler.toml', 'wrangler.free.toml']
const TIMEOUT_MS = 60_000

/** `unknown` is true only when a write may or may not have been saved. */
class TursoError extends Error {
  constructor(message, unknown = false) {
    super(message)
    this.unknown = unknown
  }
}

// The rule of the Worker's driver (cloudflare/src/lib/sql/libsqlDriver.ts, `refused`, `answered` and `atomic`): after a write
// has left, only a rejected statement, a quota block or a confirmed rollback says it was not saved.
const REJECTED_CODE = /^SQLITE_(?:ERROR|CONSTRAINT|MISMATCH|TOOBIG|RANGE|AUTH)(?:_[A-Z]+)?$/
const rejected = (error) => error?.code === 'BLOCKED' || REJECTED_CODE.test(String(error?.code ?? ''))
const unknownWrite = (what) => new TursoError(`${what} Whether it was saved is unknown; read the ledger first.`, true)
// Only a plain code is ever printed: the server's message can carry data.
const codeOf = (error) => (/^[A-Z][A-Z0-9_]{0,59}$/.test(String(error?.code ?? '')) ? error.code : 'no code')

// ---------------------------------------------------------------- which database

/** 'd1' unless [vars] sets DB_BACKEND to exactly "libsql"; anything unclear throws, so no tool guesses. */
function backendOfToml(text) {
  let section = ''
  let backend = 'd1'
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const header = /^\[\[?([^\]]+)\]\]?/.exec(line)
    if (header) { section = header[1].trim(); continue }
    if (!/\bDB_BACKEND\b/.test(line.replace(/#.*$/, ''))) continue
    const value = /^DB_BACKEND\s*=\s*"([^"]*)"\s*(?:#.*)?$/.exec(line)
    if (section !== 'vars' || !value || (value[1] !== '' && value[1] !== 'libsql')) throw new TursoError('The DB_BACKEND setting in the Worker config is not one this tool understands.')
    backend = value[1] === 'libsql' ? 'libsql' : 'd1'
  }
  return backend
}

/** Both plan configs must agree. `read(name)` answers a config's text. */
function backendOf(read) {
  const [paid, free] = CONFIGS.map((name) => backendOfToml(read(name)))
  if (paid !== free) throw new TursoError('wrangler.toml and wrangler.free.toml name different databases.')
  return paid
}

const readBackend = (cloudflareDir) => backendOf((name) => fs.readFileSync(path.join(cloudflareDir, name), 'utf8'))

/** True for a wrangler command line that reads or changes the main D1 database, which after the move is the old one. */
function touchesMainDatabase(args) {
  const words = args.map(String)
  return words.includes('d1') && words.includes(MAIN_DATABASE) && !words.includes('--local')
}

// ---------------------------------------------------------------- statements

const QUOTED = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\r\n]*|\/\*[\s\S]*?\*\//g

/** Splits a batch with no trigger in it at each `;` outside a literal or comment. */
function splitStatements(sql) {
  const masked = String(sql).replace(QUOTED, (part) => 'x'.repeat(part.length))
  const out = []
  let start = 0
  for (let i = 0; i <= masked.length; i += 1) {
    if (i < masked.length && masked[i] !== ';') continue
    const one = sql.slice(start, i).trim()
    if (one) out.push(one)
    start = i + 1
  }
  return out
}

const isOneRead = (sql) => /^\s*(?:select|with)\b/i.test(sql) && splitStatements(sql).length === 1

// ---------------------------------------------------------------- tokens

/** Turso database tokens are JWTs whose payload says `a: "ro"` when read-only. A token that does not say so is treated as able to write. */
function isReadOnlyToken(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')).a === 'ro'
  } catch {
    return false
  }
}

function baseUrl(env) {
  const url = String(env.TURSO_DB_URL || '').trim()
  let host = ''
  try { host = /^(?:libsql|https):\/\//i.test(url) ? new URL(url.replace(/^libsql:/i, 'https:')).hostname : '' } catch { host = '' }
  if (!host.endsWith('.turso.io')) throw new TursoError('TURSO_DB_URL is missing or is not a Turso address.')
  return `https://${host}`
}

function checkToken(env) {
  const token = String(env.TURSO_CHECK_TOKEN || '').trim()
  if (!token) throw new TursoError('TURSO_CHECK_TOKEN is not set.')
  if (!isReadOnlyToken(token)) throw new TursoError('TURSO_CHECK_TOKEN is not a read-only key; a check never runs with a key that can write.')
  return token
}

function writeToken(env) {
  const token = String(env.TURSO_MIGRATE_TOKEN || '').trim()
  if (!token) throw new TursoError('TURSO_MIGRATE_TOKEN is not set.')
  return token
}

// ---------------------------------------------------------------- the wire (Hrana 2 over HTTP)

async function pipeline({ env, token, requests, fetchImpl = fetch, write = false }) {
  const url = `${baseUrl(env)}/v2/pipeline`
  const noAnswer = (what) => (write ? unknownWrite(what) : new TursoError(what))
  let response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ baton: null, requests: [...requests, { type: 'close' }] }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'manual',
    })
  } catch {
    throw noAnswer('No answer came from the database.')
  }
  if (!response.ok) {
    const { status } = response
    // A redirect, a timed-out request or a server failure may come after the write ran.
    if (write && ((status >= 300 && status < 400) || status >= 500 || status === 408 || status === 499)) throw unknownWrite(`The database gave no usable answer (HTTP ${status}).`)
    throw new TursoError(`The database refused the request (HTTP ${status}).`)
  }
  const body = await response.json().catch(() => null)
  if (!body || !Array.isArray(body.results) || body.results.length !== requests.length + 1 || typeof body.results[0]?.type !== 'string') throw noAnswer('The database answer could not be read.')
  return body.results
}

const decode = (cell) => {
  if (cell.type === 'null') return null
  if (cell.type === 'integer') return Number(cell.value)
  if (cell.type === 'blob') return [...Buffer.from(cell.base64, 'base64')]
  return cell.value
}

/** The shape `wrangler d1 execute --json` gives for one statement, so every reader of that shape stays as it is. */
function resultSet(result, size) {
  const names = result.cols.map((col) => col.name)
  return {
    success: true,
    results: result.rows.map((row) => Object.fromEntries(row.map((cell, i) => [names[i], decode(cell)]))),
    meta: {
      changes: result.affected_row_count,
      rows_read: result.rows_read ?? 0,
      rows_written: result.rows_written ?? 0,
      changed_db: result.affected_row_count > 0,
      ...(size ? { size_after: size } : {}),
    },
  }
}

const stmt = (sql) => ({ sql, args: [], want_rows: true })
const SIZE_SQL = 'SELECT page_count * page_size AS size FROM pragma_page_count(), pragma_page_size()'

async function readOne(sql, { env, fetchImpl }) {
  const [answer, size] = await pipeline({ env, fetchImpl, token: checkToken(env), requests: [{ type: 'execute', stmt: stmt(sql) }, { type: 'execute', stmt: stmt(SIZE_SQL) }] })
  if (answer.type !== 'ok') throw new TursoError(`The database refused the statement (${codeOf(answer.error)}).`)
  const bytes = size.type === 'ok' ? decode(size.response.result.rows[0]?.[0] ?? { type: 'null' }) : null
  return [resultSet(answer.response.result, bytes)]
}

/** All or nothing, one result per statement. */
async function writeBatch(statements, { env, fetchImpl }) {
  const steps = [{ stmt: stmt('PRAGMA foreign_keys = ON') }, { condition: { type: 'ok', step: 0 }, stmt: stmt('BEGIN IMMEDIATE') }]
  for (const sql of statements) steps.push({ condition: { type: 'ok', step: steps.length - 1 }, stmt: stmt(sql) })
  const commit = steps.length
  steps.push({ condition: { type: 'ok', step: commit - 1 }, stmt: stmt('COMMIT') })
  steps.push({ condition: { type: 'not', cond: { type: 'ok', step: commit } }, stmt: stmt('ROLLBACK') })
  const [answer] = await pipeline({ env, fetchImpl, write: true, token: writeToken(env), requests: [{ type: 'batch', batch: { steps } }] })
  if (answer.type !== 'ok') {
    if (rejected(answer.error)) throw new TursoError(`The database refused the batch (${codeOf(answer.error)}).`)
    throw unknownWrite(`The batch failed (${codeOf(answer.error)}).`)
  }
  const { step_results: results, step_errors: errors } = answer.response?.result ?? {}
  if (!Array.isArray(results) || !Array.isArray(errors) || results.length !== steps.length) throw unknownWrite('The database answer could not be read.')
  // The first step gates every other one, so its failure means nothing ran.
  if (errors[0] || !results[0]) throw new TursoError(`The batch was not saved (${codeOf(errors[0])}).`)
  const rolledBack = Boolean(results[commit + 1]) && !errors[commit + 1]
  for (let slot = 1; slot <= commit; slot += 1) {
    if (!errors[slot]) continue
    // A failed COMMIT that left nothing to roll back may have committed.
    if (slot === commit && !rolledBack) throw unknownWrite(`The batch's COMMIT failed (${codeOf(errors[slot])}).`)
    throw new TursoError(`The batch was not saved (${codeOf(errors[slot])}).`)
  }
  if (!results[commit]) {
    if (rolledBack) throw new TursoError('The batch was not saved; it was rolled back.')
    throw unknownWrite('The commit step did not run.')
  }
  try {
    return results.slice(2, commit).map((result) => resultSet(result))
  } catch {
    throw unknownWrite('The database answer could not be read.')
  }
}

/** Stands in for runWrangler(['d1', 'execute', ..., '--command', sql]): the same { code, stdout, stderr, timedOut }, and on a failure `unknown`. */
async function executeAsWrangler(args, { env = process.env, fetchImpl } = {}) {
  try {
    const at = args.indexOf('--command')
    if (args[0] !== 'd1' || args[1] !== 'execute' || at < 0) throw new TursoError('The database is on Turso: this D1 command would use the old database and is refused.')
    const sql = String(args[at + 1])
    const sets = isOneRead(sql) ? await readOne(sql, { env, fetchImpl }) : await writeBatch(splitStatements(sql), { env, fetchImpl })
    return { code: 0, stdout: JSON.stringify(sets), stderr: '', timedOut: false }
  } catch (error) {
    return { code: 1, stdout: '', stderr: error instanceof TursoError ? error.message : 'The database call failed.', timedOut: false, unknown: error.unknown === true }
  }
}

// ---------------------------------------------------------------- database updates

const MIGRATION_NAME = /^\d{4}_[A-Za-z0-9_.-]+\.sql$/

async function appliedMigrations(options) {
  const [set] = await readOne('SELECT name FROM d1_migrations ORDER BY name', options)
  return set.results.map((row) => row.name)
}

async function pendingMigrations({ dir, ...options }) {
  const applied = new Set(await appliedMigrations(options))
  // An empty ledger is a database nothing was copied into, never a database to build from the first file.
  if (applied.size === 0) throw new TursoError('The update ledger on Turso is empty; nothing is applied to it.')
  return fs.readdirSync(dir).filter((name) => MIGRATION_NAME.test(name) && !applied.has(name)).sort()
}

/** Each file and its ledger row are one transaction: a file that fails leaves neither, and no later file is tried. */
async function applyMigrations({ dir, env = process.env, fetchImpl }) {
  const token = writeToken(env)
  const applied = []
  for (const name of await pendingMigrations({ dir, env, fetchImpl })) {
    const script = `PRAGMA foreign_keys = ON;\nBEGIN IMMEDIATE;\n${fs.readFileSync(path.join(dir, name), 'utf8')}\n;\nINSERT INTO d1_migrations (name) VALUES ('${name}');\nCOMMIT;`
    const [answer] = await pipeline({ env, fetchImpl, token, write: true, requests: [{ type: 'sequence', sql: script }] })
      .catch((error) => { throw Object.assign(new TursoError(`Database update ${name}: ${error.message}`, error.unknown === true), { applied }) })
    if (answer.type !== 'ok') {
      const failure = rejected(answer.error)
        ? new TursoError(`Database update ${name} failed; it was not applied (${codeOf(answer.error)}).`)
        : unknownWrite(`Database update ${name} failed (${codeOf(answer.error)}).`)
      throw Object.assign(failure, { applied })
    }
    // Only an answer that says the script ran counts as applied.
    if (answer.response?.type !== 'sequence') throw Object.assign(unknownWrite(`Database update ${name}: the database answer could not be read.`), { applied })
    applied.push(name)
  }
  return applied
}

module.exports = {
  MAIN_DATABASE, TursoError, backendOfToml, backendOf, readBackend, touchesMainDatabase, splitStatements, isOneRead, isReadOnlyToken,
  executeAsWrangler, appliedMigrations, pendingMigrations, applyMigrations,
}
