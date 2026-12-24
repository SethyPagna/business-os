// The owner's side of shop requests. Only approveRequest writes "approved", and only after the
// owner's session and a fresh six-digit code.
import { getDb } from '../../src/lib/db'
import { auditStatement } from './audit'
import { network, refuse, type ConsoleContext } from './env'
import { PLATFORM_LIMITS } from './platformLimits'
import { requireRecentCode } from './session'
import { addressKey, checkAddress, checkPlan, checkText } from './shopRequestRules'

const OPEN_AT_REVISION = "id = @id AND state = 'requested' AND revision = @revision"
const DAY_MS = 24 * 60 * 60 * 1000
const NOTE_MAX = 200
const REQUEST_COLUMNS = 'id, reference, shop_name, address, contact_name, phone, plan, language, state, revision, created_at, decided_at, decision_note'

async function eraseOld(c: ConsoleContext) {
  const due = `SELECT id FROM shop_requests WHERE state = 'refused' AND erased_at IS NULL AND decided_at < @cut ORDER BY id LIMIT @batch`
  const params = { cut: new Date(Date.now() - PLATFORM_LIMITS.eraseRefusedAfterDays * DAY_MS).toISOString(), batch: PLATFORM_LIMITS.erasedPerPageOpen }
  const at = new Date().toISOString()
  await getDb(c.env).batchOnce([
    {
      sql: `INSERT INTO audit_log (at, event, network, detail) SELECT @at, 'shop_request_erased', @network, CAST(n AS TEXT) FROM (SELECT COUNT(*) AS n FROM (${due})) WHERE n > 0`,
      params: { ...params, at, network: network(c) },
    },
    {
      sql: `UPDATE shop_requests SET shop_name = '', contact_name = '', phone = '', decision_note = '', erased_at = @at WHERE id IN (${due})`,
      params: { ...params, at },
    },
  ])
}

// Waiting requests first, then decided ones, each newest first. `before` is the last id of the page above.
export async function shopList(c: ConsoleContext) {
  const sent = c.req.query('before')
  const before = sent === undefined ? null : idOf(sent)
  if (sent !== undefined && before === null) return refuse(c, 400, 'bad_request')
  await eraseOld(c)
  const db = getDb(c.env)
  const size = PLATFORM_LIMITS.rowsPerPage
  const cursor = before === null ? null
    : await db.prepare('SELECT state FROM shop_requests WHERE id = @id').get<{ state: string }>({ id: before })
  const top = Number.MAX_SAFE_INTEGER
  const pastWaiting = !!cursor && cursor.state !== 'requested'
  const rows: Record<string, unknown>[] = pastWaiting ? [] : await db.prepare(`SELECT ${REQUEST_COLUMNS} FROM shop_requests WHERE state = 'requested' AND id < @before ORDER BY id DESC LIMIT @n`)
    .all({ before: before ?? top, n: size + 1 })
  if (rows.length <= size) {
    // +state keeps the walk on the id order, so it stops as soon as the page is full.
    rows.push(...await db.prepare(`SELECT ${REQUEST_COLUMNS} FROM shop_requests WHERE +state <> 'requested' AND id < @before ORDER BY id DESC LIMIT @n`)
      .all({ before: pastWaiting ? before : top, n: size + 1 - rows.length }))
  }
  const requests = rows.slice(0, size)
  const count = await db.prepare(`SELECT COUNT(*) AS n FROM shop_requests WHERE state = 'requested'`).get<{ n: number }>()
  const shops = await db.prepare('SELECT id, address, shop_name, plan, state FROM shops ORDER BY id').all()
  return c.json({ waiting: Number(count?.n || 0), requests, shops, nextBefore: rows.length > size ? requests[size - 1].id : null })
}

const idOf = (value: string | undefined): number | null => (/^[1-9]\d{0,14}$/.test(value || '') ? Number(value) : null)
const only = (body: Record<string, unknown>, fields: string) => Object.keys(body).sort().join() === fields
const validRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1

// Why a decision's batch changed nothing.
async function unchanged(c: ConsoleContext, id: number, revision: number) {
  const row = await getDb(c.env).prepare('SELECT state, revision FROM shop_requests WHERE id = @id').get<{ state: string; revision: number }>({ id })
  if (!row) return refuse(c, 404, 'not_found')
  return refuse(c, 409, row.state !== 'requested' || row.revision !== revision ? 'changed' : 'address_taken')
}

export async function approveRequest(c: ConsoleContext, body: Record<string, unknown>) {
  const id = idOf(c.req.param('id'))
  if (id === null) return refuse(c, 404, 'not_found')
  const { revision } = body
  if (!only(body, 'address,plan,revision') || !validRevision(revision) || typeof body.address !== 'string' || typeof body.plan !== 'string') {
    return refuse(c, 400, 'bad_request')
  }
  const address = checkAddress(body.address)
  const plan = checkPlan(body.plan)
  if (address.reason || plan.reason) {
    return refuse(c, 422, 'invalid', { fields: { ...(address.reason ? { address: address.reason } : {}), ...(plan.reason ? { plan: plan.reason } : {}) } })
  }
  const refused = await requireRecentCode(c)
  if (refused) return refused

  const values = { id, revision, address: address.value, plan: plan.value, key: addressKey(address.value), at: new Date().toISOString() }
  const inserted = 'EXISTS (SELECT 1 FROM shops WHERE request_id = @id)'
  const results = await getDb(c.env).batchOnce([
    {
      sql: `INSERT INTO shops (address, address_key, shop_name, plan, state, request_id, created_at, state_changed_at)
        SELECT @address, @key, shop_name, @plan, 'approved', id, @at, @at FROM shop_requests
        WHERE ${OPEN_AT_REVISION} AND NOT EXISTS (SELECT 1 FROM shops WHERE address = @address OR address_key = @key)`,
      params: values,
    },
    {
      sql: `INSERT INTO audit_log (at, event, network, detail) SELECT @at, 'shop_request_approved', @network,
        json_object('request', id, 'asked_address', address, 'asked_plan', plan, 'address', @address, 'plan', @plan)
        FROM shop_requests WHERE ${OPEN_AT_REVISION} AND ${inserted}`,
      params: { ...values, network: network(c) },
    },
    {
      sql: `UPDATE shop_requests SET state = 'approved', revision = revision + 1, decided_at = @at WHERE ${OPEN_AT_REVISION} AND ${inserted}`,
      params: values,
    },
  ])
  if (!Number(results[0]?.meta?.changes)) return unchanged(c, id, revision)
  return c.json({ ok: true })
}

export async function refuseRequest(c: ConsoleContext, body: Record<string, unknown>) {
  const id = idOf(c.req.param('id'))
  if (id === null) return refuse(c, 404, 'not_found')
  const { revision } = body
  if (!only(body, 'note,revision') || !validRevision(revision) || typeof body.note !== 'string') return refuse(c, 400, 'bad_request')
  const note = checkText(body.note, 0, NOTE_MAX)
  if (note.reason) return refuse(c, 422, 'invalid', { fields: { note: note.reason } })

  const where = { sql: `EXISTS (SELECT 1 FROM shop_requests WHERE ${OPEN_AT_REVISION})`, params: { id, revision } }
  const results = await getDb(c.env).batchOnce([
    auditStatement('shop_request_refused', network(c), String(id), where),
    {
      sql: `UPDATE shop_requests SET state = 'refused', revision = revision + 1, decided_at = @at, decision_note = @note WHERE ${OPEN_AT_REVISION}`,
      params: { id, revision, note: note.value, at: new Date().toISOString() },
    },
  ])
  if (!Number(results[1]?.meta?.changes)) return unchanged(c, id, revision)
  return c.json({ ok: true })
}
