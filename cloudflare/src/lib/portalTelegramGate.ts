import { b64url, botIdFromToken, isUsableSecret, parseWebhookCidrs, sha256Bytes, webhookSecretConfigured, type ClassifiedUpdate, type PortalTelegramEnv, type PortalTelegramReplyId } from './portalTelegramToken'
import { getPlanLimits } from './planTier'
import { governorCounter } from './readBudgetCount'
import type { D1Compat } from './db'
import type { Env } from '../index'

// G38 S3c: "is Telegram sign-in available", and the per-isolate memo of its switch.
// Design: AMEND-g38-lean-writes-1.2 sections 2.9, 8.1 and 8.3.
// Only the exact text 'true' turns the switch on (ruling, wave 2).

export const TELEGRAM_SIGNIN_SWITCH_KEY = 'customer_portal_telegram_signin_enabled'

export const TELEGRAM_SIGNIN_BOT_KEY = 'customer_portal_telegram_bot_name'

// S-G1 (section 7): the one read the gate does. The bot comes with it for the link, the shop's name for the bot's question.
const GATE_SQL = "SELECT key, value FROM settings WHERE key IN ('customer_portal_telegram_signin_enabled', 'customer_portal_telegram_bot_name', 'business_name')"

// everSet: the owner has used the switch at least once, on or off, so there can be members to look after.
export type PortalTelegramGate = { enabled: boolean; everSet: boolean; shopName: string; bot: string }

const GATE_OFF: PortalTelegramGate = { enabled: false, everSet: false, shopName: '', bot: '' }

type GateDb = Pick<D1Compat, 'prepare'>

type Memo = { value: PortalTelegramGate; at: number; graceUsed: boolean }
let memo: Memo | null = null

export function resetPortalTelegramGateMemo(): void {
  memo = null
}

// One S-G1 per memo period per isolate, once a value has resolved. A failed read keeps the previous value for one more period; with no previous
// value, or after that one period, the switch counts as off.
export async function readPortalTelegramGate(env: PortalTelegramEnv, db: GateDb, nowMs: number = Date.now()): Promise<PortalTelegramGate> {
  const periodMs = getPlanLimits(env).portalTelegramGateMemoSeconds * 1000
  if (memo && nowMs >= memo.at && nowMs - memo.at < periodMs) return memo.value
  // Only a resolved value is shared between requests. A read in flight belongs to the request that started it: awaiting
  // another request's promise can hang for good once that request answered or was cancelled (workerd), so a request that
  // finds no fresh value runs its own S-G1.
  // The memo object is its own version: every write makes a new one. A failure decides the grace only if the memo is still the
  // one this request found; if another outcome landed first (a success, or a failure that already took the grace), this one changes nothing.
  const seen = memo
  try {
    const rows = await db.prepare(GATE_SQL).all<{ key: string; value: unknown }>()
    const stored = new Map(rows.map((row) => [row.key, row.value]))
    const value = {
      enabled: stored.get(TELEGRAM_SIGNIN_SWITCH_KEY) === 'true', everSet: stored.has(TELEGRAM_SIGNIN_SWITCH_KEY),
      shopName: String(stored.get('business_name') ?? ''), bot: String(stored.get(TELEGRAM_SIGNIN_BOT_KEY) ?? ''),
    }
    memo = { value, at: nowMs, graceUsed: false }
    return value
  } catch {
    if (memo !== seen) return memo ? memo.value : GATE_OFF
    if (memo && !memo.graceUsed) memo = { value: memo.value, at: nowMs, graceUsed: true }
    else memo = { value: GATE_OFF, at: nowMs, graceUsed: true }
    return memo.value
  }
}

// On the last stage of the day's database allowance only the till's own work goes on, so new Telegram sign-ins wait for the
// next day. The stage is what this isolate already knows (readBudgetCount.ts): no query, and an unknown stage pauses nothing.
export function telegramSigninPaused(env: Env): boolean {
  if (governorCounter.modeNow() !== 'on' || !getPlanLimits(env).governorEnforces) return false
  return governorCounter.reading(env)?.zone === 'black'
}

const USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{4,31}$/

export function normalizeBotUsername(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const bare = value.startsWith('@') ? value.slice(1) : value
  return USERNAME_PATTERN.test(bare) ? bare : null
}

export type TelegramSigninEnv = PortalTelegramEnv & { PORTAL_TELEGRAM_BOT_USERNAME?: string }

// What Connect stores of the bot (routes/portalTelegramSetup.ts): its number and the name Telegram gave. The number is in the
// token too, so after a change of the token the old name counts for nothing until the new bot is connected.
export function storedBot(env: PortalTelegramEnv, username: string): string {
  return `${botIdFromToken(env.PORTAL_TELEGRAM_BOT_TOKEN)}:${username}`
}

export const telegramBotId = (env: PortalTelegramEnv): string | null => botIdFromToken(env.PORTAL_TELEGRAM_BOT_TOKEN)

// The bot's public name, for the link. A name in the shop's settings file goes first; no shop needs one there.
export function telegramBotName(env: TelegramSigninEnv, stored: unknown): string | null {
  const fromFile = normalizeBotUsername(env.PORTAL_TELEGRAM_BOT_USERNAME)
  if (fromFile) return fromFile
  const [id, name] = String(stored ?? '').split(':')
  return id !== '' && id === botIdFromToken(env.PORTAL_TELEGRAM_BOT_TOKEN) ? normalizeBotUsername(name) : null
}

// The secrets the shop must have before the switch means anything (section 2.9). No default for any of them: a client that
// sets none stays dark.
export async function telegramSigninConfigured(env: TelegramSigninEnv): Promise<boolean> {
  if (!(await webhookSecretConfigured(env))) return false
  if (!isUsableSecret(env.PORTAL_ABUSE_HMAC_SECRET)) return false
  if (botIdFromToken(env.PORTAL_TELEGRAM_BOT_TOKEN) === null) return false
  if (parseWebhookCidrs(env.PORTAL_TELEGRAM_WEBHOOK_CIDRS) === null) return false
  return true
}

// On, with a connected bot and every secret: only then does a customer see the button.
export async function telegramSigninAvailable(env: TelegramSigninEnv, gate: { enabled: boolean; bot?: unknown }): Promise<boolean> {
  return gate?.enabled === true && telegramBotName(env, gate.bot) !== null && (await telegramSigninConfigured(env))
}

// The one try before sign-in may be switched on: an administrator presses Start, shares their number with the bot's button, then forwards
// that card back with their name hidden. Real Telegram has to mark the first and not the second. It makes no account and keeps no number.
export const TELEGRAM_TRY_KEY = 'customer_portal_telegram_try'
export const TELEGRAM_TRIED_KEY = 'customer_portal_telegram_tried_at'
export const TELEGRAM_TRY_SECONDS = 900

export type TelegramTryStep = 'start' | 'share' | 'forward' | 'no-mark' | 'card-passes' | 'done'
// card: the message of the first card, which Telegram may deliver a second time.
export type TelegramTry = { hash: string; until: number; tg: number | null; step: TelegramTryStep; card?: unknown }

type TryDb = Pick<D1Compat, 'prepare' | 'batch'>

const SAVE_TRY_SQL = 'UPDATE settings SET value = @next, updated_at = CURRENT_TIMESTAMP WHERE key = @key AND value = @previous'
// Each runs only where the statement before it saved this try.
const AFTER_TRY = 'WHERE EXISTS (SELECT 1 FROM settings WHERE key = @key AND value = @next)'
const TRIED_SQL = `INSERT INTO settings (key, value, updated_at) SELECT @tried_key, @now, CURRENT_TIMESTAMP ${AFTER_TRY}
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
// Only where nobody has turned the switch off by hand: never touched, or put off by the connection of another bot.
export const TELEGRAM_SWITCH_TRY_AGAIN = 'try_again'
const SWITCH_ON_SQL = `INSERT INTO settings (key, value, updated_at) SELECT @switch_key, 'true', CURRENT_TIMESTAMP ${AFTER_TRY}
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE settings.value = '${TELEGRAM_SWITCH_TRY_AGAIN}'`

const tryHash = async (token: string) => b64url(await sha256Bytes(token))

export function parseTelegramTry(raw: unknown): TelegramTry | null {
  try {
    const value = JSON.parse(String(raw)) as TelegramTry
    return typeof value?.hash === 'string' && Number.isFinite(value.until) ? value : null
  } catch {
    return null
  }
}

// A start token of the same shape as a customer's, which no signing key ever made.
export async function startTelegramTry(db: TryDb, nowMs: number = Date.now()): Promise<string> {
  const token = b64url(crypto.getRandomValues(new Uint8Array(38)))
  const value: TelegramTry = { hash: await tryHash(token), until: nowMs + TELEGRAM_TRY_SECONDS * 1000, tg: null, step: 'start' }
  await db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (@key, @value, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run({ key: TELEGRAM_TRY_KEY, value: JSON.stringify(value) })
  return token
}

export type TelegramTryAnswer = { reply: PortalTelegramReplyId; removeKeyboard?: boolean; passed?: boolean; switchedOn?: boolean }

// One message to the bot while sign-in is off. null: it is not part of a running try, and is answered as any other.
export async function advanceTelegramTry(db: TryDb, update: ClassifiedUpdate, nowMs: number = Date.now()): Promise<TelegramTryAnswer | null> {
  if (update.kind !== 'start' && update.kind !== 'contact') return null
  const previous = (await db.prepare('SELECT value FROM settings WHERE key = @key').get<{ value: string }>({ key: TELEGRAM_TRY_KEY }))?.value
  const current = parseTelegramTry(previous)
  if (!current || current.until <= nowMs) return null
  const params = (step: TelegramTryStep, more: Partial<TelegramTry> = {}) => ({ key: TELEGRAM_TRY_KEY, previous, next: JSON.stringify({ ...current, ...more, tg: update.fromId, step }) })
  const save = async (step: TelegramTryStep, answer: TelegramTryAnswer, more?: Partial<TelegramTry>) => ((await db.prepare(SAVE_TRY_SQL).run(params(step, more))).changes > 0 ? answer : null)

  if (update.kind === 'start') {
    if ((current.tg !== null && current.tg !== update.fromId) || (current.step !== 'start' && current.step !== 'share')) return null
    if ((await tryHash(update.token)) !== current.hash) return null
    return save('share', { reply: 'R-TRY-SHARE' })
  }
  if (current.tg !== update.fromId) return null
  const own = update.cardUserId === update.fromId
  if (current.step === 'share') {
    if (!own || update.forwarded) return { reply: 'R-OWN-NUMBER' }
    return update.marked ? save('forward', { reply: 'R-TRY-FORWARD', removeKeyboard: true }, { card: update.messageId }) : save('no-mark', { reply: 'R-TRY-NO-MARK', removeKeyboard: true })
  }
  if (current.step !== 'forward') return null
  if (!own || update.messageId === current.card) return { reply: 'R-TRY-FORWARD' }
  if (update.forwarded) return { reply: 'R-TRY-HIDE' }
  if (update.marked) return save('card-passes', { reply: 'R-TRY-CARD' })
  const done = { ...params('done'), tried_key: TELEGRAM_TRIED_KEY, now: new Date(nowMs).toISOString(), switch_key: TELEGRAM_SIGNIN_SWITCH_KEY }
  const [saved, , switched] = (await db.batch([{ sql: SAVE_TRY_SQL, params: done }, { sql: TRIED_SQL, params: done }, { sql: SWITCH_ON_SQL, params: done }])) as Array<{ meta?: { changes?: number } }>
  if (!(Number(saved?.meta?.changes ?? 0) > 0)) return null
  const switchedOn = Number(switched?.meta?.changes ?? 0) > 0
  return { reply: switchedOn ? 'R-TRY-ON' : 'R-TRY-WORKED', passed: true, switchedOn }
}
