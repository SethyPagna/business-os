// The one way a request for a shop is stored. A public door may call only this.
import { getDb } from '../../src/lib/db'
import { auditStatement } from './audit'
import { countStatement, retryAfter, type Gate } from './counters'
import { sha256Hex } from './crypto'
import type { ConsoleEnv } from './env'
import { PLATFORM_LIMITS } from './platformLimits'
import { addressKey, FIELDS, parseShopRequest, type ShopRequest } from './shopRequestRules'

export type IntakeAnswer = {
  status: 200 | 201 | 400 | 409 | 422 | 429 | 500 | 503
  code: string
  reference?: string
  fields?: Record<string, string>
  retryAfterSeconds?: number
}

const DAY_MS = 24 * 60 * 60 * 1000
const WAITING_RETRY_SECONDS = 60 * 60
const REFERENCE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const REFERENCE_TRIES = 4

function newReference(): string {
  const fair = 256 - (256 % REFERENCE_LETTERS.length)
  let reference = ''
  while (reference.length < 6) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1))
    if (byte < fair) reference += REFERENCE_LETTERS[byte % REFERENCE_LETTERS.length]
  }
  return reference
}

const gatesFor = (network: string): Gate[] => [
  { bucket: 'console:shop:network', key: network, max: PLATFORM_LIMITS.requestsPerNetworkPerDay, windowMs: DAY_MS },
  { bucket: 'console:shop:day', key: 'all', max: PLATFORM_LIMITS.requestsPerDay, windowMs: DAY_MS },
]

const waitingCount = `(SELECT COUNT(*) FROM shop_requests WHERE state = 'requested')`

async function stored(env: ConsoleEnv, requestKey: string, hash: string): Promise<IntakeAnswer | null> {
  const row = await getDb(env).prepare('SELECT body_hash, reference FROM shop_requests WHERE request_key = @requestKey')
    .get<{ body_hash: string; reference: string }>({ requestKey })
  if (!row) return null
  return row.body_hash === hash ? { status: 200, code: 'received', reference: row.reference } : { status: 409, code: 'request_key_reused' }
}

// Seconds to wait when a limit is full, else 0. Reads only.
async function fullFor(env: ConsoleEnv, gates: Gate[]): Promise<number> {
  let wait = 0
  for (const gate of gates) wait = Math.max(wait, await retryAfter(env, gate))
  if (wait) return wait
  const row = await getDb(env).prepare(`SELECT ${waitingCount} AS n`).get<{ n: number }>()
  return Number(row?.n) >= PLATFORM_LIMITS.waitingRequests ? WAITING_RETRY_SECONDS : 0
}

async function store(env: ConsoleEnv, values: ShopRequest, hash: string, network: string): Promise<IntakeAnswer> {
  const db = getDb(env)
  const gates = gatesFor(network)
  for (let attempt = 0; attempt < REFERENCE_TRIES; attempt += 1) {
    const now = Date.now()
    const at = new Date(now).toISOString()
    const reference = newReference()
    const free = gates.map((_, i) => `NOT EXISTS (SELECT 1 FROM rate_counters WHERE bucket = @bucket${i} AND client_key = @key${i} AND window_start > @cut${i} AND count >= @max${i})`)
    const gateParams = Object.fromEntries(gates.flatMap((g, i) => [[`bucket${i}`, g.bucket], [`key${i}`, g.key], [`cut${i}`, now - g.windowMs], [`max${i}`, g.max]]))
    const mine = { sql: 'EXISTS (SELECT 1 FROM shop_requests WHERE request_key = @requestKey AND reference = @reference)', params: { requestKey: values.request_key, reference } }
    // The insert decides: limits, duplicates and clashes are settled inside this one transaction,
    // and the counts and the audit row follow only the row this call really wrote.
    const results = await db.batchOnce([
      {
        sql: `INSERT INTO shop_requests (request_key, body_hash, reference, shop_name, address, contact_name, phone, plan, language, state, network, created_at)
          SELECT @request_key, @hash, @reference, @shop_name, @address, @contact_name, @phone, @plan, @language, 'requested', @network, @at
          WHERE ${free.join(' AND ')} AND ${waitingCount} < @maxWaiting ON CONFLICT DO NOTHING`,
        params: { ...values, hash, reference, network, at, ...gateParams, maxWaiting: PLATFORM_LIMITS.waitingRequests },
      },
      ...gates.map((gate) => countStatement(gate, now, mine)),
      {
        sql: `INSERT INTO audit_log (at, event, network, detail) SELECT @at, 'shop_requested', @network, CAST(id AS TEXT) FROM shop_requests WHERE request_key = @requestKey AND reference = @reference`,
        params: { at, network, requestKey: values.request_key, reference },
      },
    ])
    if (Number(results[0]?.meta?.changes)) return { status: 201, code: 'received', reference }
    const again = await stored(env, values.request_key, hash)
    if (again) return again
    const waiting = await db.prepare(`SELECT 1 AS n FROM shop_requests WHERE phone = @phone AND address = @address AND state = 'requested'`)
      .get({ phone: values.phone, address: values.address })
    if (waiting) return { status: 409, code: 'already_requested' }
    const wait = await fullFor(env, gates)
    if (wait) return { status: 429, code: 'too_many_requests', retryAfterSeconds: wait }
    // Nothing else refuses the insert, so the reference was taken: draw another.
  }
  return { status: 500, code: 'server_error' }
}

export async function submitShopRequest(env: ConsoleEnv, raw: unknown, networkKey: string): Promise<IntakeAnswer> {
  if (env.SHOP_REQUESTS !== 'on') return { status: 503, code: 'closed' }
  try {
    const parsed = parseShopRequest(raw)
    if (parsed.code === 'bad_request') return { status: 400, code: 'bad_request' }
    if (parsed.code === 'invalid') return { status: 422, code: 'invalid', fields: parsed.fields }
    const values = parsed.values
    const hash = await sha256Hex(JSON.stringify(FIELDS.map((field) => values[field])))
    const before = await stored(env, values.request_key, hash)
    if (before) return before
    const taken = await getDb(env).prepare('SELECT 1 AS n FROM shops WHERE address = @address OR address_key = @key LIMIT 1')
      .get({ address: values.address, key: addressKey(values.address) })
    if (taken) return { status: 409, code: 'address_taken' }
    const wait = await fullFor(env, gatesFor(networkKey))
    // The same request may have been stored while the limits were read.
    if (wait) return (await stored(env, values.request_key, hash)) || { status: 429, code: 'too_many_requests', retryAfterSeconds: wait }
    return await store(env, values, hash, networkKey)
  } catch (error) {
    // Nothing of the request or of the database's words goes to the log or the caller.
    console.error('[console] shop request not stored', (error as Error)?.name)
    return { status: 500, code: 'server_error' }
  }
}
