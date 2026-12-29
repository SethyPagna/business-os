import { Hono, type Context } from 'hono'
import { actorSnapshot } from '../lib/actorSnapshot'
import { customerIsProfileSql } from '../lib/anonymousCustomer'
import { audit } from '../lib/audit'
import { requireAuth, type SessionUser } from '../lib/auth'
import { bumpVersions } from '../lib/cache'
import { getDb } from '../lib/db'
import { normalizeMemberCode } from '../lib/memberCode'
import { getActionTier } from '../lib/permissions'
import { canonicalizePhone } from '../lib/phone'
import { countPortalDevices } from '../lib/portalSession'
import { readPortalTelegramGate, telegramSigninConfigured } from '../lib/portalTelegramGate'
import { portalNowIso } from '../lib/portalTelegramToken'
import type { Env } from '../index'

// Contacts > Members: who signed in on the website, and what staff decide about them. Seeing needs View on Contacts; acting needs
// what editing a customer needs. A member is linked only to a customer with the same phone number Telegram proved.
// Until the owner has used the sign-in switch once, every address here passes the request on, as if this file did not exist.

type Vars = { Bindings: Env; Variables: { user: SessionUser } }
const app = new Hono<Vars>()

app.use('*', async (c, next) => {
  const inUse = (await telegramSigninConfigured(c.env)) && (await readPortalTelegramGate(c.env, getDb(c.env))).everSet
  return inUse ? next() : c.notFound()
})
app.use('*', requireAuth)
app.use('*', async (c, next) => {
  if (getActionTier(c.get('user'), 'contacts', 'view') === 'none') return c.json({ error: 'You do not have permission to view contacts.', code: 'forbidden' }, 403)
  return next()
})

const PAGE_SIZE = 50
const STATES: Record<string, string> = {
  all: "a.status <> 'closed'",
  unlinked: "a.status <> 'closed' AND a.contact_id IS NULL",
  linked: 'a.contact_id IS NOT NULL',
  paused: "a.status = 'suspended'",
  closed: "a.status = 'closed'",
}

type MemberRow = {
  id: number; member_code: string | null; name: string; phone: string | null; status: string; link_version: number; contact_id: number | null
  created_at: string | null; last_seen_at: string | null; has_telegram: number; phone_proved_at: string | null; customer_name: string | null; customer_number: string | null
  customer_phone: string | null
}
type Suggestion = { id: number; name: string | null; number: string | null; phone?: string | null }

// Last seen is the hourly stamp of the member's sessions; portal_accounts.last_seen_at is only written by a sign-in.
const MEMBER_SQL = `SELECT a.id, a.member_code, a.name, a.phone, a.status, a.link_version, a.contact_id, a.created_at,
    (SELECT MAX(strftime('%Y-%m-%dT%H:%M:%fZ', s.last_seen_at)) FROM portal_sessions s WHERE s.account_id = a.id) AS last_seen_at,
    a.telegram_user_id IS NOT NULL AS has_telegram, a.telegram_verified_at AS phone_proved_at,
    c.name AS customer_name, c.membership_number AS customer_number, NULLIF(c.phone_normalized, '') AS customer_phone
  FROM portal_accounts a LEFT JOIN customers c ON c.id = a.contact_id`

function memberView(row: MemberRow, suggestions: Suggestion[] = []) {
  return {
    id: row.id, memberCode: row.member_code, name: row.name, phone: row.phone, status: row.status, version: row.link_version,
    createdAt: row.created_at, lastSeenAt: row.last_seen_at, phoneProvedAt: row.phone_proved_at, telegram: row.has_telegram === 1,
    customer: row.contact_id === null ? null : { id: row.contact_id, name: row.customer_name, number: row.customer_number, phone: row.customer_phone },
    suggestions,
  }
}

const canBeLinked = (row: MemberRow) => row.contact_id === null && row.status !== 'closed' && row.phone !== null && row.has_telegram === 1

// The customers who carry a member's proved phone and belong to no member yet.
// sql-bound-params: bounded by construction, at most one phone for each of the PAGE_SIZE members shown.
async function suggestionsFor(env: Env, rows: MemberRow[]): Promise<Map<string, Suggestion[]>> {
  const phones = rows.filter(canBeLinked).map((row) => row.phone as string)
  const found = new Map<string, Suggestion[]>()
  if (!phones.length) return found
  const customers = await getDb(env).prepare(`SELECT c.id, c.name, c.membership_number AS number, c.phone_normalized AS phone FROM customers c
    WHERE c.phone_normalized IN (${phones.map(() => '?').join(',')}) AND c.phone_normalized IS NOT NULL AND c.phone_normalized != ''
      AND ${customerIsProfileSql('c')} AND NOT EXISTS (SELECT 1 FROM portal_accounts p WHERE p.contact_id = c.id)
    ORDER BY c.id`).all<Suggestion & { phone: string }>(phones)
  for (const { phone, ...customer } of customers) found.set(phone, [...(found.get(phone) ?? []), customer])
  return found
}

app.get('/', async (c) => {
  const state = STATES[c.req.query('state') || 'all']
  if (!state) return c.json({ error: 'Unknown filter.', code: 'invalid_filter' }, 400)
  const page = Math.max(1, Math.floor(Number(c.req.query('page')) || 1))
  const search = String(c.req.query('q') || '').trim().slice(0, 80)
  const params = { limit: PAGE_SIZE + 1, offset: (page - 1) * PAGE_SIZE, text: search.toLowerCase(), code: normalizeMemberCode(search), phone: canonicalizePhone(search) }
  const matches = search ? 'AND (a.member_code = @code OR a.phone = @phone OR instr(lower(a.name), @text) > 0)' : ''
  const rows = await getDb(c.env).prepare(`${MEMBER_SQL} WHERE ${state} ${matches} ORDER BY a.id DESC LIMIT @limit OFFSET @offset`).all<MemberRow>(params)
  const shown = rows.slice(0, PAGE_SIZE)
  const suggestions = await suggestionsFor(c.env, shown)
  return c.json({ items: shown.map((row) => memberView(row, canBeLinked(row) ? suggestions.get(row.phone as string) : [])), page, more: rows.length > PAGE_SIZE })
})

app.get('/:id/history', async (c) => {
  const id = Number(c.req.param('id'))
  const items = await getDb(c.env).prepare(`SELECT e.id, e.action, COALESCE(u.username, e.user_name) AS userName, e.note, e.created_at AS createdAt,
      b.name AS customerBefore, n.name AS customerAfter
    FROM portal_member_events e LEFT JOIN users u ON u.id = e.user_id LEFT JOIN customers b ON b.id = e.customer_before LEFT JOIN customers n ON n.id = e.customer_after
    WHERE e.account_id = @id ORDER BY e.link_version DESC LIMIT 100`).all({ id })
  return c.json({ items, devices: await countPortalDevices(c.env, id, portalNowIso()) })
})

// What each action changes, and the state it starts from. The rest is the same for all: one step of the member's counter, one line
// in the history, nothing at all when someone else was first.
const ACTIONS: Record<string, { set: string; from: string; signsOut?: boolean; refused: string }> = {
  link: {
    set: 'contact_id = @customer',
    from: `status <> 'closed' AND contact_id IS NULL AND telegram_user_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM customers c WHERE c.id = @customer AND c.phone_normalized = portal_accounts.phone AND ${customerIsProfileSql('c')})`,
    refused: 'The customer must have the same phone number as the member.',
  },
  unlink: { set: 'contact_id = NULL', from: 'contact_id IS NOT NULL', refused: 'This member is not linked.' },
  pause: { set: "status = 'suspended'", from: "status = 'active'", refused: 'This member is not active.' },
  resume: { set: "status = 'active'", from: "status = 'suspended'", refused: 'This member is not paused.' },
  // The next Telegram has to prove the number in Contacts, so a customer who changed that too opens the same account.
  new_telegram: {
    set: `telegram_user_id = NULL, password_hash = NULL, phone = COALESCE((SELECT NULLIF(c.phone_normalized, '') FROM customers c WHERE c.id = portal_accounts.contact_id), phone)`,
    from: "status <> 'closed' AND telegram_verified_at IS NOT NULL", signsOut: true, refused: 'This member has no Telegram.',
  },
  close: {
    set: "status = 'closed', closed_at = @now, contact_id = NULL, password_hash = NULL, email = NULL, cart_json = NULL, wishlist_json = NULL",
    from: "status <> 'closed'", signsOut: true, refused: 'This member is already closed.',
  },
}

const EVENT_SQL = `INSERT INTO portal_member_events (account_id, link_version, action, customer_before, customer_after, user_id, user_name, note, created_at)
  SELECT a.id, a.link_version, @action, @before, a.contact_id, @user, @user_name, @note, @now
  FROM portal_accounts a WHERE a.id = @id AND a.link_version = @next`

const SIGN_OUT_SQL = `UPDATE portal_sessions SET revoked_at = @now WHERE account_id = @id AND revoked_at IS NULL
  AND EXISTS (SELECT 1 FROM portal_member_events e WHERE e.account_id = @id AND e.link_version = @next)`

const changedMeanwhile = (c: Context<Vars>) => c.json({ error: 'Someone else changed this member. Look at it again.', code: 'member_changed' }, 409)

app.post('/:id/actions', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'contacts', 'edit') !== 'full') return c.json({ error: 'This needs full Contacts permission with Edit.', code: 'forbidden' }, 403)
  const body = await c.req.json<Record<string, unknown>>().then((value) => value ?? {}, () => ({}) as Record<string, unknown>)
  const name = String(body.action || '')
  const action = Object.hasOwn(ACTIONS, name) ? ACTIONS[name] : null
  const customer = name === 'link' ? Number(body.customerId) : null
  if (!action || !Number.isInteger(body.version) || (customer !== null && !Number.isInteger(customer))) return c.json({ error: 'This action is not known.', code: 'invalid_action' }, 400)

  const db = getDb(c.env)
  const id = Number(c.req.param('id'))
  // next_version is past the newest line of the history too: a restored backup can bring an older counter than the history that stayed.
  const load = () => db.prepare(`SELECT m.*, MAX(m.link_version, COALESCE((SELECT MAX(e.link_version) FROM portal_member_events e WHERE e.account_id = m.id), 0)) + 1 AS next_version
    FROM (${MEMBER_SQL} WHERE a.id = @id) m`).get<MemberRow & { next_version: number }>({ id })
  const member = await load()
  if (!member) return c.json({ error: 'Member not found.', code: 'member_not_found' }, 404)
  if (member.link_version !== body.version) return changedMeanwhile(c)

  const params = {
    id, customer, action: name, version: member.link_version, next: member.next_version, before: member.contact_id, now: portalNowIso(),
    user: user.id, user_name: actorSnapshot(user), note: String(body.note ?? '').trim().slice(0, 500) || null,
  }
  const change = `UPDATE portal_accounts SET ${action.set}, link_version = @next, updated_at = @now
    WHERE id = @id AND link_version = @version AND contact_id IS @before AND ${action.from}`
  try {
    const [changed] = await db.batch([{ sql: change, params }, { sql: EVENT_SQL, params }, ...(action.signsOut ? [{ sql: SIGN_OUT_SQL, params }] : [])])
    if (!(Number(changed?.meta?.changes ?? 0) > 0)) return c.json({ error: action.refused, code: `member_${name}_refused` }, 409)
  } catch (error) {
    const unique = /UNIQUE constraint failed: (\S+)/i.exec(error instanceof Error ? error.message : String(error))
    if (!unique) throw error
    if (unique[1].startsWith('portal_accounts.phone')) return c.json({ error: 'Another member already has the phone number in Contacts.', code: 'member_phone_taken' }, 409)
    // Two people at once: the counter's unique line in the history, or the customer who went to another member a moment before.
    return changedMeanwhile(c)
  }
  await bumpVersions(c.env, ['customers']).catch(() => {})
  await audit(c.env, user.id, actorSnapshot(user), `member_${name}`, 'portal_account', id, { customerBefore: member.contact_id, customerAfter: customer, note: params.note })
  const after = (await load())!
  const suggestions = canBeLinked(after) ? (await suggestionsFor(c.env, [after])).get(after.phone as string) : []
  return c.json({ member: memberView(after, suggestions) })
})

export default app
