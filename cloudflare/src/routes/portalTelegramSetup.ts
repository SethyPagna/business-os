import { Hono, type Context } from 'hono'
import { actorSnapshot } from '../lib/actorSnapshot'
import { audit } from '../lib/audit'
import { getSessionUser, type SessionUser } from '../lib/auth'
import { bumpVersions } from '../lib/cache'
import { getDb } from '../lib/db'
import { isAdminControlUser } from '../lib/permissions'
import { normalizeBotUsername, parseTelegramTry, resetPortalTelegramGateMemo, startTelegramTry, storedBot, telegramBotName, TELEGRAM_SIGNIN_BOT_KEY, TELEGRAM_SIGNIN_SWITCH_KEY, TELEGRAM_SWITCH_TRY_AGAIN, TELEGRAM_TRIED_KEY, TELEGRAM_TRY_KEY, TELEGRAM_TRY_SECONDS, telegramSigninConfigured, type TelegramSigninEnv } from '../lib/portalTelegramGate'
import { botIdFromToken, portalNowIso } from '../lib/portalTelegramToken'
import { isStaffHostname } from '../lib/publicHostGate'
import type { Env } from '../index'
import { PORTAL_TELEGRAM_WEBHOOK_PATH } from './portalTelegram'

// The Connect button of the Website Editor: an administrator connects the shop's sign-in bot to this shop, and sees whether it is.
// No answer, log line or record holds the token, the secret or Telegram's own words. For anybody else the address does not exist.

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()

app.use('*', async (c, next) => {
  const user = await getSessionUser(c)
  if (!user || !isAdminControlUser(user)) return c.notFound()
  c.set('user', user)
  return next()
})

const CONNECTED_AT_KEY = 'customer_portal_telegram_connected_at'
const TELEGRAM_TIMEOUT_MS = 5000

type WebhookInfo = { url?: string; last_error_date?: number }

async function askTelegram<T>(env: TelegramSigninEnv, method: string, body: Record<string, unknown> = {}): Promise<T | null> {
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.PORTAL_TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    })
    const answer = await response.json<{ ok?: boolean; result?: T }>()
    return answer.ok ? (answer.result ?? null) : null
  } catch {
    return null // not logged: the address of the call holds the token
  }
}

function webhookAddress(env: Env): string | null {
  try {
    const url = new URL(PORTAL_TELEGRAM_WEBHOOK_PATH, env.BUSINESS_OS_ADMIN_URL)
    return url.protocol === 'https:' && isStaffHostname(url.hostname) ? url.href : null
  } catch {
    return null
  }
}

// What must be right before Telegram is asked anything. The staff bot has a connection of its own, which a second one would cut.
async function setupProblem(env: TelegramSigninEnv): Promise<'not_ready' | 'staff_bot' | null> {
  if (!(await telegramSigninConfigured(env)) || !webhookAddress(env)) return 'not_ready'
  return botIdFromToken(env.PORTAL_TELEGRAM_BOT_TOKEN) === botIdFromToken(env.TELEGRAM_BOT_TOKEN) ? 'staff_bot' : null
}

async function connection(c: Context) {
  const env = c.env as TelegramSigninEnv
  const problem = await setupProblem(env)
  if (problem) return { state: problem }
  const info = await askTelegram<WebhookInfo>(env, 'getWebhookInfo')
  if (!info) return { state: 'unreachable' }
  if (info.url && info.url !== webhookAddress(env)) return { state: 'used_elsewhere' }
  const stored = new Map((await getDb(env).prepare('SELECT key, value FROM settings WHERE key IN (@bot, @since)')
    .all<{ key: string; value: string }>({ bot: TELEGRAM_SIGNIN_BOT_KEY, since: CONNECTED_AT_KEY })).map((row) => [row.key, row.value]))
  const bot = telegramBotName(env, stored.get(TELEGRAM_SIGNIN_BOT_KEY))
  const since = stored.get(CONNECTED_AT_KEY)
  if (!info.url || !bot || !since) return { state: 'not_connected' }
  const failedAt = info.last_error_date ? portalNowIso(info.last_error_date * 1000) : null
  // Telegram keeps the last failure for ever; one from before the bot was connected is over.
  return { state: 'connected', bot, since, lastErrorAt: failedAt && failedAt > since ? failedAt : null }
}

app.get('/', async (c) => c.json(await connection(c)))

// Answers how things stand afterwards, connected or not.
app.post('/connect', async (c) => {
  const env = c.env as TelegramSigninEnv
  const now = await connection(c)
  if (now.state === 'not_ready' || now.state === 'staff_bot' || now.state === 'used_elsewhere') return c.json(now)
  // Which bot the token belongs to, Telegram says; nobody types a name.
  const bot = normalizeBotUsername((await askTelegram<{ username?: string }>(env, 'getMe'))?.username)
  if (!bot) return c.json({ state: 'unreachable' })
  const fromFile = normalizeBotUsername(env.PORTAL_TELEGRAM_BOT_USERNAME)
  if (fromFile && fromFile.toLowerCase() !== bot.toLowerCase()) return c.json({ state: 'other_bot', bot: fromFile })
  const connected = await askTelegram<boolean>(env, 'setWebhook', {
    url: webhookAddress(env), secret_token: env.PORTAL_TELEGRAM_WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true,
  })
  if (!connected) return c.json({ state: 'unreachable' })
  const stored = storedBot(env, bot)
  // What a try proved holds for the bot it was made with: another bot puts the sign-in off and is tried again.
  const otherBot = "EXISTS (SELECT 1 FROM settings WHERE key = @bot_key AND substr(value, 1, instr(value, ':')) <> substr(@bot, 1, instr(@bot, ':')))"
  await getDb(env).batch([
    {
      sql: `UPDATE settings SET value = @off, updated_at = CURRENT_TIMESTAMP WHERE key = @switch_key AND value = 'true' AND ${otherBot}`,
      params: { off: TELEGRAM_SWITCH_TRY_AGAIN, switch_key: TELEGRAM_SIGNIN_SWITCH_KEY, bot_key: TELEGRAM_SIGNIN_BOT_KEY, bot: stored },
    },
    {
      sql: `DELETE FROM settings WHERE key IN (@tried_key, @try_key) AND ${otherBot}`,
      params: { tried_key: TELEGRAM_TRIED_KEY, try_key: TELEGRAM_TRY_KEY, bot_key: TELEGRAM_SIGNIN_BOT_KEY, bot: stored },
    },
    {
      sql: `INSERT INTO settings (key, value, updated_at) VALUES (@bot_key, @bot, CURRENT_TIMESTAMP), (@since_key, @since, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      params: { bot_key: TELEGRAM_SIGNIN_BOT_KEY, bot: stored, since_key: CONNECTED_AT_KEY, since: portalNowIso() },
    },
  ])
  resetPortalTelegramGateMemo()
  await bumpVersions(env, ['settings'])
  const user = c.get('user')
  await audit(env, user.id, actorSnapshot(user), 'connect', 'portal_telegram', null, { bot })
  return c.json(await connection(c))
})

// Where the try stands, from the database alone: the panel asks again and again while the administrator is on the phone.
async function tryState(env: Env) {
  const rows = new Map((await getDb(env).prepare('SELECT key, value FROM settings WHERE key IN (@switch_key, @tried_key, @try_key)')
    .all<{ key: string; value: string }>({ switch_key: TELEGRAM_SIGNIN_SWITCH_KEY, tried_key: TELEGRAM_TRIED_KEY, try_key: TELEGRAM_TRY_KEY })).map((row) => [row.key, row.value]))
  const running = parseTelegramTry(rows.get(TELEGRAM_TRY_KEY))
  const over = running && (running.step === 'no-mark' || running.step === 'card-passes' || running.step === 'done')
  return {
    tried: rows.has(TELEGRAM_TRIED_KEY),
    switch: rows.get(TELEGRAM_SIGNIN_SWITCH_KEY) ?? null,
    step: running && (over || running.until > Date.now()) ? running.step : null,
  }
}

app.get('/try', async (c) => c.json(await tryState(c.env)))

app.post('/try', async (c) => {
  const env = c.env as TelegramSigninEnv
  const now = await connection(c)
  if (now.state !== 'connected') return c.json({ error: 'Connect the bot first.', code: 'telegram_not_connected' }, 409)
  if ((await tryState(env)).switch === 'true') return c.json({ error: 'Telegram sign-in is already on.', code: 'telegram_already_on' }, 409)
  const token = await startTelegramTry(getDb(env))
  const user = c.get('user')
  await audit(env, user.id, actorSnapshot(user), 'try_started', 'portal_telegram', null, {})
  return c.json({ link: `https://t.me/${now.bot}?start=${token}`, expiresInSeconds: TELEGRAM_TRY_SECONDS })
})

export default app
