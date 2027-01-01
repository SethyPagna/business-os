import { Hono, type Context, type Next } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { getDb } from '../lib/db'
import type { EdgeLimitEnv } from '../lib/edgeLimit'
import { getPlanLimits } from '../lib/planTier'
import { PORTAL_CONSENT_VERSION } from '../lib/portalAccounts'
import {
  countPortalDevices,
  getPortalAccountState,
  hashToken,
  PORTAL_COOKIE_NAME,
  PORTAL_SESSION_MS,
  randomToken,
  revokeOtherPortalSessions,
  setPortalCookie,
  type PortalAccount,
} from '../lib/portalSession'
import { audit, auditRefusalOnce } from '../lib/audit'
import { bumpVersions } from '../lib/cache'
import { broadcast } from '../durable-objects/broadcastHub'
import { advanceTelegramTry, readPortalTelegramGate, resetPortalTelegramGateMemo, telegramBotId, telegramBotName, telegramSigninConfigured, telegramSigninPaused, TELEGRAM_SIGNIN_SWITCH_KEY, type PortalTelegramGate, type TelegramSigninEnv } from '../lib/portalTelegramGate'
import { joinFromContact, recordPendingStart } from '../lib/portalTelegramJoin'
import { confirmKnownMember, phnomPenhHm, startForKnownMember, type ConfirmButton } from '../lib/portalTelegramSignIn'
import { portalTelegramButtonText, portalTelegramReplyText, replyLanguage, type PortalTelegramLang, type PortalTelegramTextParams } from '../lib/portalTelegramText'
import {
  b64url,
  classifyUpdate,
  cookieMatchesBinding,
  isAuthenticWebhookRequest,
  mintStartToken,
  parseCookieS,
  pollScheduleMs,
  PORTAL_TELEGRAM_LOCALES,
  portalNowIso,
  startBinding,
  ticketValue,
  verifyStartToken,
  type ClassifiedUpdate,
  type PortalTelegramReplyId,
} from '../lib/portalTelegramToken'
import { isStaffHostname } from '../lib/publicHostGate'
import { getClientNetworkKey } from '../lib/rateLimit'
import { admitRequestBody, SMALL_BODY_BYTES } from '../lib/requestBodyGuard'
import type { Env } from '../index'

// Customers sign in with Telegram (G38 S3e): the website starts and waits, the bot asks, the customer taps.
// Mounted after routes/portal.ts, whose credential guard and no-store rule therefore run first. While sign-in is off or not
// set up, every handler passes the request on, so the shop answers exactly as if this file did not exist.

const app = new Hono<{ Bindings: Env }>()
type PortalContext = Context<{ Bindings: Env }>

export const PORTAL_TELEGRAM_WEBHOOK_PATH = '/api/portal/telegram/webhook'
const START_COOKIE = 'bos_portal_tg'
const START_COOKIE_PATH = '/api/portal/auth/telegram'
const AUTHENTIC = 'portalTelegramAuthentic'

const signinEnv = (c: Context) => c.env as TelegramSigninEnv

async function openGate(env: TelegramSigninEnv): Promise<(PortalTelegramGate & { bot: string }) | null> {
  if (!(await telegramSigninConfigured(env))) return null
  const gate = await readPortalTelegramGate(env, getDb(env))
  const bot = telegramBotName(env, gate.bot)
  return gate.enabled && bot ? { ...gate, bot } : null
}

// Start and poll have a limit of their own, per network and shop, counted at the edge with the sign-in limiter of wrangler.toml.
// A missing or failing limiter admits: it is a guard, and neither address writes a row without the customer's tap.
async function tooManyFrom(c: PortalContext): Promise<Response | null> {
  const limiter = (c.env as EdgeLimitEnv).SIGN_IN_LIMITER
  const key = `${new URL(c.req.url).hostname}|telegram-sign-in|${getClientNetworkKey(c.req.raw)}`
  if (!limiter || (await limiter.limit({ key }).then((answer) => answer.success, () => true))) return null
  c.header('Retry-After', '60')
  return c.json({ error: 'Too many requests. Please wait a minute and try again.', code: 'rate_limited' }, 429)
}

const jsonBody = (c: Context) => c.req.json<Record<string, unknown>>().then((body) => body ?? {}, () => ({}) as Record<string, unknown>)

// 10 to 99, every number equally likely: 180 is the largest multiple of 90 that fits a byte.
function randomCode(): number {
  for (;;) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1))
    if (byte < 180) return 10 + (byte % 90)
  }
}

// The cookie holds this browser's secret and the sign-in it waits for.
const waitingCookie = (c: Context) => {
  const [secret, token] = (getCookie(c, START_COOKIE) ?? '').split('.')
  return { browserSecret: parseCookieS(secret), token }
}

// A phone often drops the page while Telegram is open. The button pressed again then goes on with the sign-in that waits: the same number, and a
// tap already made counts. Not in its last two minutes, not in another language, and not after Cancel.
const RESUME_SECONDS_LEFT = 120
async function waitingStart(c: PortalContext, env: TelegramSigninEnv, body: Record<string, unknown>) {
  const { browserSecret, token } = waitingCookie(c)
  const verified = browserSecret && body.fresh !== true ? await verifyStartToken(env, token) : null
  if (!verified || !browserSecret || verified.locale !== body.locale || !(await cookieMatchesBinding(verified, browserSecret))) return null
  const expiresInSeconds = verified.expiry - Math.floor(Date.now() / 1000)
  return expiresInSeconds > RESUME_SECONDS_LEFT ? { token, code: verified.code, expiresInSeconds } : null
}

app.post('/auth/telegram/start', async (c, next) => {
  const env = signinEnv(c)
  const gate = await openGate(env)
  if (!gate) return next()
  const refused = (await tooManyFrom(c)) ?? (await admitRequestBody(c, SMALL_BODY_BYTES))
  if (refused) return refused
  if (telegramSigninPaused(env)) {
    return c.json({ error: 'Telegram sign-in is paused until 07:00. Customers who are signed in stay signed in.', code: 'portal_telegram_paused' }, 503)
  }
  const body = await jsonBody(c)
  const locale = PORTAL_TELEGRAM_LOCALES.indexOf(String(body.locale))
  if (body.acceptTerms !== true || body.ageConfirmed !== true || locale < 0) {
    return c.json({ error: 'Accept the terms and confirm your age first.', code: 'portal_telegram_bad_request' }, 400)
  }
  const limits = getPlanLimits(env)
  const answer = (start: { token: string | null; code: number; expiresInSeconds: number }, retryAfterMs: number) => c.json({
    ...start, link: `https://t.me/${gate.bot}?start=${start.token}`, retryAfterMs, pollForMs: limits.portalTelegramPollWindowMs,
  })
  const waiting = await waitingStart(c, env, body)
  if (waiting) return answer(waiting, 0)
  const browserSecret = crypto.getRandomValues(new Uint8Array(32))
  const code = randomCode()
  const token = await mintStartToken(env, { locale, termsAccepted: true, ageConfirmed: true, code, binding: await startBinding(browserSecret) })
  setCookie(c, START_COOKIE, `${b64url(browserSecret)}.${token}`, {
    httpOnly: true, secure: true, sameSite: 'Strict', path: START_COOKIE_PATH, maxAge: limits.portalTelegramTokenTtlSeconds,
  })
  return answer({ token, code, expiresInSeconds: limits.portalTelegramTokenTtlSeconds }, pollScheduleMs(limits)[0])
})

// S-C1: the customer's tap left a ticket; the browser that started turns it into its session. One of two polls at once wins.
export const S_C1 = `UPDATE portal_sessions
SET token_hash = @session_hash, expires_at = @session_expires_at, last_seen_at = @now
WHERE token_hash = @ticket
  AND revoked_at IS NULL
  AND datetime(expires_at) > datetime(@now)
  AND EXISTS (SELECT 1 FROM portal_accounts a WHERE a.id = portal_sessions.account_id AND a.status = 'active')
RETURNING account_id`

// S-C2: the session this browser held before ends, but only when S-C1 made the new one.
export const S_C2 = `UPDATE portal_sessions SET revoked_at = @now
WHERE token_hash = @old_hash
  AND substr(token_hash, 1, 4) <> 'tg1:'
  AND revoked_at IS NULL
  AND datetime(expires_at) > datetime(@now)
  AND EXISTS (SELECT 1 FROM portal_sessions WHERE token_hash = @session_hash)`

async function claimTicket(c: PortalContext, ticket: string): Promise<boolean> {
  const sessionToken = randomToken()
  const nowMs = Date.now()
  const expiresAt = portalNowIso(nowMs + PORTAL_SESSION_MS)
  const held = getCookie(c, PORTAL_COOKIE_NAME)
  const params = {
    ticket,
    now: portalNowIso(nowMs),
    session_hash: await hashToken(sessionToken),
    session_expires_at: expiresAt,
    old_hash: held ? await hashToken(held) : null,
  }
  const [claim] = await getDb(c.env).batch([{ sql: S_C1, params }, ...(held ? [{ sql: S_C2, params }] : [])])
  if (!claim?.results?.length) return false
  setPortalCookie(c, sessionToken, expiresAt)
  deleteCookie(c, START_COOKIE, { path: START_COOKIE_PATH, secure: true })
  return true
}

app.post('/auth/telegram/poll', async (c, next) => {
  const env = signinEnv(c)
  if (!(await openGate(env))) return next()
  const refused = (await tooManyFrom(c)) ?? (await admitRequestBody(c, SMALL_BODY_BYTES))
  if (refused) return refused
  const body = await jsonBody(c)
  const verified = await verifyStartToken(env, body.token)
  const { browserSecret } = waitingCookie(c)
  if (verified && browserSecret && (await cookieMatchesBinding(verified, browserSecret))) {
    const ticket = await ticketValue(env, verified)
    if (ticket && (await claimTicket(c, ticket))) return c.json({ status: 'signed_in' })
    const gaps = pollScheduleMs(getPlanLimits(env))
    const attempt = Number.isInteger(body.attempt) && Number(body.attempt) > 0 ? Number(body.attempt) : 0
    return c.json({ status: 'waiting', retryAfterMs: gaps[Math.min(attempt, gaps.length - 1)] })
  }
  // An old link, or a second tab started after this one. The cookie stays: it may belong to that second tab.
  const state = await getPortalAccountState(c)
  return c.json({ status: state.status === 'unauthenticated' ? 'restart' : 'signed_in' })
})

async function signedInMember(c: PortalContext): Promise<PortalAccount | Response> {
  const state = await getPortalAccountState(c)
  if (state.status === 'reconsent_required') return c.json({ error: 'Please agree to the current policies to continue.', code: 'portal_consent_required', consentVersion: PORTAL_CONSENT_VERSION }, 428)
  return state.account ?? c.json({ error: 'Not signed in', code: 'portal_unauthenticated' }, 401)
}

app.get('/account/devices', async (c, next) => {
  if (!(await openGate(signinEnv(c)))) return next()
  const member = await signedInMember(c)
  if (member instanceof Response) return member
  return c.json({ count: await countPortalDevices(c.env, member.id, portalNowIso()) })
})

app.post('/account/devices/sign-out-others', async (c, next) => {
  if (!(await openGate(signinEnv(c)))) return next()
  const member = await signedInMember(c)
  if (member instanceof Response) return member
  const current = await hashToken(getCookie(c, PORTAL_COOKIE_NAME) ?? '')
  return c.json({ revoked: await revokeOtherPortalSessions(c.env, member.id, current, portalNowIso()) })
})

/**
 * Mounted on the webhook's address before anything that reads the database: only Telegram, on the staff host and with the
 * shop's secret, gets past it. Everybody else gets the answer of an address that does not exist, whether sign-in is on or off.
 */
export async function portalTelegramWebhookGate(c: Context, next: Next): Promise<Response | void> {
  if (!isStaffHostname(new URL(c.req.url).hostname)) return c.notFound()
  const verdict = await isAuthenticWebhookRequest(signinEnv(c), c.req.method, c.req.raw.headers)
  if (!verdict.ok) return c.notFound()
  c.set(AUTHENTIC, true)
  return next()
}

type AnsweredUpdate = Exclude<ClassifiedUpdate, { kind: 'ignore' }>
type BotReply = PortalTelegramTextParams & { id: PortalTelegramReplyId; lang: PortalTelegramLang; buttons?: ConfirmButton[]; removeKeyboard?: boolean }

const languageOf = (update: AnsweredUpdate) => replyLanguage(null, update.kind === 'stale' ? null : update.languageCode)

// A refusal is noted as every other refusal is (lib/audit.ts): once per reason in ten minutes, with no number, token or Telegram id.
const REFUSALS: Partial<Record<PortalTelegramReplyId, string>> = {
  'R-OWN-NUMBER': 'foreign_card', 'R-STALE': 'old_link', 'R-TOO-MANY': 'too_many_tries', 'R-CAP': 'too_many_tries', 'R-BUSY': 'too_many_tries',
  'R-TRY-NO-MARK': 'no_mark', 'R-TRY-CARD': 'old_card_passes',
}
const refusalOf = (update: AnsweredUpdate, reply: BotReply) => (
  reply.id === 'R-OWN-NUMBER' && update.kind === 'contact' && !update.marked && !update.forwarded && update.cardUserId === update.fromId ? 'no_mark' : REFUSALS[reply.id]
)

function keyboardFor(reply: BotReply): Record<string, unknown> | null {
  if (reply.buttons) return { inline_keyboard: [reply.buttons.map((button) => ({ text: button.text, callback_data: button.data }))] }
  const ask = portalTelegramButtonText(reply.id, reply.lang)
  if (ask) return { keyboard: [[{ text: ask, request_contact: true }]], resize_keyboard: true, one_time_keyboard: true }
  return reply.removeKeyboard ? { remove_keyboard: true } : null
}

// The answer to Telegram's own request carries the bot's reply; the Worker never calls Telegram for it.
function botMethod(update: AnsweredUpdate, reply: BotReply): Record<string, unknown> {
  const text = portalTelegramReplyText(reply.id, reply.lang, reply)
  if (update.kind === 'callback' || update.kind === 'stale') return { method: 'answerCallbackQuery', callback_query_id: update.callbackId, text, show_alert: true }
  const keyboard = keyboardFor(reply)
  return { method: 'sendMessage', chat_id: update.fromId, text, ...(keyboard ? { reply_markup: keyboard } : {}) }
}

// A message while sign-in is off: part of the administrator's try, or answered as off. The try row is read fresh, with no memo.
async function tryReply(c: PortalContext, env: TelegramSigninEnv, update: AnsweredUpdate, lang: PortalTelegramLang): Promise<BotReply> {
  const off: BotReply = { id: 'R-OFF', lang }
  if (!(await telegramSigninConfigured(env))) return off
  const gate = await readPortalTelegramGate(env, getDb(env))
  const answer = gate.enabled || !telegramBotName(env, gate.bot) ? null : await advanceTelegramTry(getDb(env), update)
  if (!answer) return off
  if (answer.passed) {
    resetPortalTelegramGateMemo()
    await bumpVersions(env, ['settings'])
    await audit(env, null, 'system', 'try_passed', 'portal_telegram', null, { switchedOn: answer.switchedOn })
    if (answer.switchedOn) c.executionCtx.waitUntil(broadcast(c.env, 'settings', { action: 'update', keys: [TELEGRAM_SIGNIN_SWITCH_KEY] }))
  }
  return { id: answer.reply, lang, removeKeyboard: answer.removeKeyboard }
}

async function replyTo(c: PortalContext, env: TelegramSigninEnv, update: AnsweredUpdate): Promise<BotReply> {
  const lang = languageOf(update)
  if (update.kind === 'stale') return { id: 'R-STALE', lang }
  const gate = await openGate(env)
  if (!gate) return tryReply(c, env, update, lang)
  const db = getDb(env)
  switch (update.kind) {
    case 'help':
      return { id: 'R-HELP', lang }
    case 'callback':
      return confirmKnownMember(env, db, update)
    case 'contact': {
      const { reply, removeKeyboard } = await joinFromContact(db, env, update)
      return { id: reply, lang, removeKeyboard }
    }
    case 'start': {
      const outcome = await startForKnownMember(env, db, update)
      if (outcome.kind === 'reply') return { ...outcome, shopName: gate.shopName }
      const { verified } = outcome
      const ticket = await ticketValue(env, verified)
      if (!ticket) return { id: 'R-STALE', lang: outcome.lang }
      const { reply } = await recordPendingStart(db, env, { tg: update.fromId, ticket, flags: verified.flags, expirySeconds: verified.expiry })
      return { id: reply, lang: outcome.lang, startedHm: phnomPenhHm(verified.startedAtSeconds), shopName: gate.shopName }
    }
  }
}

app.post('/telegram/webhook', async (c, next) => {
  if ((c as Context).get(AUTHENTIC) !== true) return next()
  const refused = await admitRequestBody(c, SMALL_BODY_BYTES)
  // Too large is accepted unread: Telegram would send the same update again until it hears 200.
  if (refused) return refused.status === 413 ? c.body(null, 200) : refused
  const update = classifyUpdate(await jsonBody(c), telegramBotId(signinEnv(c)))
  if (update.kind === 'ignore') return c.body(null, 200)
  // Telegram sends an update again until it hears 200, so a failure is a reply too.
  try {
    const reply = await replyTo(c, signinEnv(c), update)
    const refused = refusalOf(update, reply)
    if (refused) c.executionCtx.waitUntil(auditRefusalOnce(c.env, null, 'system', PORTAL_TELEGRAM_WEBHOOK_PATH, refused))
    return c.json(botMethod(update, reply))
  } catch (error) {
    console.error('[portal-telegram] update not handled:', error instanceof Error ? error.message : 'unknown')
    return c.json(botMethod(update, { id: 'R-LATER', lang: languageOf(update) }))
  }
})

export default app
