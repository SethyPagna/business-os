import { coalesceReads } from './coalesce'
import { createD1Facade, createRefusingD1 } from './d1Facade'
import { createLibsqlDriver } from './libsqlDriver'

// Which database env.DB is. No DB_BACKEND: D1, untouched (lib/db.ts never comes here). Exactly `libsql` with both secrets: Turso.
// Anything else refuses; after a move, falling back to D1 would write sales into the old database.
// No value of any setting goes into an error, a response or a log line.

export interface BackendEnv {
  DB_BACKEND?: unknown
  TURSO_DB_URL?: unknown
  TURSO_AUTH_TOKEN?: unknown
  /** Optional: exactly `v2` or `v3`; unset keeps the driver's default. */
  TURSO_PROTOCOL?: unknown
}

export type DatabaseBackend = { kind: 'd1' } | { kind: 'libsql'; url: string; authToken: string; protocol?: 'v2' | 'v3' } | { kind: 'refused' }

export const BACKEND_REFUSED_BODY = {
  success: false,
  code: 'database_backend_misconfigured',
  error: 'Database not set up. Nothing read or saved. Contact admin.',
} as const

export class DatabaseBackendRefusedError extends Error {
  readonly code = BACKEND_REFUSED_BODY.code

  constructor() {
    super(BACKEND_REFUSED_BODY.error)
    this.name = 'DatabaseBackendRefusedError'
  }
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** A Turso address only: an address setting that points anywhere else would send the shop's data there. */
function isTursoUrl(url: string): boolean {
  if (!/^(?:libsql|https):\/\//i.test(url)) return false
  try {
    const parsed = new URL(url.replace(/^libsql:/i, 'https:'))
    return parsed.hostname.endsWith('.turso.io') && !parsed.username && !parsed.password && !parsed.search && !parsed.hash
      && !parsed.port && (parsed.pathname === '' || parsed.pathname === '/')
  } catch {
    return false
  }
}

/** A token as issued: no scheme, quotes, spaces or line breaks, which would fail only after a request. */
const TOKEN_TEXT = /^[A-Za-z0-9._-]+$/

/** `kind: 'd1'` only when DB_BACKEND is missing or empty. */
export function readDatabaseBackend(env: BackendEnv): DatabaseBackend {
  if (!env.DB_BACKEND) return { kind: 'd1' }
  const url = text(env.TURSO_DB_URL)
  const authToken = text(env.TURSO_AUTH_TOKEN)
  const protocol = env.TURSO_PROTOCOL || undefined
  if (protocol !== undefined && protocol !== 'v2' && protocol !== 'v3') return { kind: 'refused' }
  return env.DB_BACKEND === 'libsql' && TOKEN_TEXT.test(authToken) && isTursoUrl(url) ? { kind: 'libsql', url, authToken, protocol } : { kind: 'refused' }
}

/** The 503 every entry point answers while the settings are unusable; null otherwise. */
export function databaseBackendRefusal(env: BackendEnv): Response | null {
  if (readDatabaseBackend(env).kind !== 'refused') return null
  return Response.json(BACKEND_REFUSED_BODY, { status: 503 })
}

// One facade per env: module caches key a WeakMap on env.DB.
const selected = new WeakMap<object, D1Database>()

function selectedDatabase(env: BackendEnv): D1Database {
  const known = selected.get(env)
  if (known) return known
  const backend = readDatabaseBackend(env)
  const database = backend.kind === 'libsql'
    ? createD1Facade(coalesceReads(createLibsqlDriver({ url: backend.url, authToken: backend.authToken, protocol: backend.protocol, fetch:(input, init) => fetch(input, init) })))
    : createRefusingD1(() => new DatabaseBackendRefusedError())
  selected.set(env, database)
  return database
}

// lib/db.ts reads this hook instead of importing the module, so it keeps its short import list for the pure tests that load it alone.
;(globalThis as unknown as Record<symbol, (env: BackendEnv) => D1Database>)[Symbol.for('business-os.database-backend.v1')] = selectedDatabase
