// Turso only. Many routes answer with an error's own message, and some store it (import jobs, action history). A database
// message names tables and columns, so every answer is checked on its way out.

const DATABASE_TEXT = /SQLite (?:error|failure)|SQLITE_[A-Z]{3,}|D1_ERROR|libsql:|constraint failed|no such (?:table|column|function)\b|syntax error|ambiguous column|datatype mismatch|incomplete input|bad JSON path|malformed JSON|too many SQL variables|database is (?:locked|busy)|Expression tree is too large/i

const UNKNOWN_OUTCOME_TEXT = /may or may not have happened/

/** Fields that carry a message. Names, notes and other data are never rewritten. */
const MESSAGE_KEY = /^(?:errors?|messages?|code|reason|warnings?|failure|details?)$|_(?:error|message|reason)$|(?:Error|Message|Reason)s?$/

export const DATABASE_ERROR_BODY = { code: 'database_error', error: 'The database could not do this. Nothing is shown here to protect your data.' } as const
export const UNKNOWN_OUTCOME_BODY = { code: 'write_outcome_unknown', error: 'The request did not finish. Its result may be unknown. Check the record before trying again.' } as const

const plain = (text: string): { code: string; error: string } => (UNKNOWN_OUTCOME_TEXT.test(text) ? UNKNOWN_OUTCOME_BODY : DATABASE_ERROR_BODY)

function walk(value: unknown, inMessage: boolean): unknown {
  if (typeof value === 'string') return inMessage && DATABASE_TEXT.test(value) ? plain(value).error : value
  if (Array.isArray(value)) return value.map((item) => walk(item, inMessage))
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) out[key] = walk(item, inMessage || MESSAGE_KEY.test(key))
  return out
}

/** A whole JSON answer with every database message replaced; a replaced top-level `error` also gets a code the page can translate. */
export function hideDatabaseTextInBody(body: unknown): unknown {
  const out = walk(body, false)
  const before = (body as { error?: unknown; code?: unknown } | null)
  if (typeof before?.error === 'string' && DATABASE_TEXT.test(before.error)) {
    const top = out as { code?: unknown }
    if (before.code === undefined || DATABASE_TEXT.test(String(before.code))) top.code = plain(before.error).code
  }
  return out
}

/** A CSV file with every field that holds a database message replaced. */
export function hideDatabaseTextInCsv(csv: string): string {
  return csv.replace(/"(?:[^"]|"")*"|[^,\r\n]+/g, (field) => (DATABASE_TEXT.test(field) ? `"${plain(field).error}"` : field))
}

export async function hideDatabaseText(response: Response): Promise<Response | null> {
  if (!/\bapplication\/json\b/i.test(response.headers.get('content-type') || '')) return null
  const text = await response.clone().text()
  if (!DATABASE_TEXT.test(text)) return null
  let body: unknown
  try { body = JSON.parse(text) } catch { return null }
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return new Response(JSON.stringify(hideDatabaseTextInBody(body)), { status: response.status, headers })
}
