'use strict'
// How the stand-in words a refusal: the code and message shape of each kind the real server sent.
// Recorded from the real server on 23 Dec 2026 (libsql parity run, both protocol versions, HTTP 200), with these NOT recorded:
// DETACH, `cannot INSERT into generated column`, a missing column in a WITH statement. `SELECT FROM` was recorded as
// `near FROM, "None"`, which the syntax-error row below does not reproduce (it words every token as ID).

const offsetOf = (sql, engine) => {
  const name = /(?:no such (?:column|function): |table )(\S+)/.exec(engine)?.[1]
  return Math.max(0, name ? sql.indexOf(name) : 0)
}
const engineError = (code) => (engine) => ({ code, message: `SQLite error: ${engine}` })
const inputError = (engine, sql) => ({ code: 'SQL_INPUT_ERROR', message: `SQLite input error: ${engine} (at offset ${offsetOf(sql, engine)})` })
const parseError = (detail) => ({ code: 'SQL_PARSE_ERROR', message: `SQL string could not be parsed: ${detail}` })
const isRead = (sql) => /^\s*(?:select|explain)\b/i.test(sql)

/** Statements the server refuses by name, before SQLite sees them. Recorded: ATTACH, VACUUM, PRAGMA journal_mode, PRAGMA user_version. */
const NOT_ALLOWED = [
  [/^\s*(?:attach|detach)\b/i, () => 'SQL ATTACH/DETACH statements are not supported for this plan'],
  [/^\s*vacuum\b/i, (sql) => sql],
  [/^\s*pragma\s+(?:journal_mode|user_version)\s*=/i, (sql) => sql],
]

// One row per kind, first match wins: [kind, the engine's own message, the answer]. Exceptions to "recorded" are listed above.
const KINDS = [
  ['unfinished statement', /^incomplete input$/, (engine, sql) => parseError(`unexpected end of input at (1, ${sql.length + 1})`)],
  ['syntax error', /^near "(.*)": syntax error$/, (engine, sql) => {
    const token = /^near "(.*)": syntax error$/.exec(engine)[1]
    return parseError(`near ID, "Some(\\"${token}\\")": syntax error at (1, ${sql.indexOf(token) + token.length + 1})`)
  }],
  ['missing column, read', /^no such column: /, (engine, sql) => (isRead(sql) ? inputError(engine, sql) : engineError('SQLITE_UNKNOWN')(engine))],
  ['missing table', /^no such table: /, engineError('SQLITE_UNKNOWN')],
  ['generated column write', /^cannot (?:UPDATE|INSERT into) generated column /, engineError('SQLITE_UNKNOWN')],
  ['table exists', /^table .* already exists$/, inputError],
  ['missing function', /^no such function: /, inputError],
  ['too many variables', /^too many SQL variables$/, inputError],
]

const PRIMARY = { 5: 'SQLITE_BUSY', 6: 'SQLITE_LOCKED', 18: 'SQLITE_TOOBIG', 19: 'SQLITE_CONSTRAINT', 20: 'SQLITE_MISMATCH', 25: 'SQLITE_RANGE' }

/** The server's answer for a statement it refuses by name, or null. */
function notAllowed(sql) {
  const found = NOT_ALLOWED.find(([pattern]) => pattern.test(sql))
  return found ? { code: 'SQL_PARSE_ERROR', message: `SQL not allowed statement: ${found[1](sql)}` } : null
}

/**
 * The answer for an engine error. Recorded: constraints (a trigger's RAISE among them) are a bare SQLITE_CONSTRAINT and a type
 * mismatch is SQLITE_MISMATCH. Not recorded: any other failure, which the server's source sends under its primary name,
 * with SQLITE_UNKNOWN for plain SQLITE_ERROR (libsql-server/src/hrana/stmt.rs, sqlite_error_code).
 */
function refusalOf(error, sql) {
  if (error.hrana) return error.hrana
  if (typeof error.errcode !== 'number') return { message: String(error && error.message ? error.message : error), code: null }
  const primary = error.errcode & 0xff
  if (primary === 1) {
    const kind = KINDS.find(([, pattern]) => pattern.test(error.message))
    if (kind) return kind[2](error.message, sql)
  }
  return engineError(PRIMARY[primary] || 'SQLITE_UNKNOWN')(error.message)
}

module.exports = { notAllowed, refusalOf }
