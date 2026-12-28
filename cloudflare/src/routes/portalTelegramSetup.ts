import { Hono, type Context } from 'hono'
import { actorSnapshot } from '../lib/actorSnapshot'
import { audit } from '../lib/audit'
import { getSessionUser, type SessionUser } from '../lib/auth'
import { bumpVersions } from '../lib/cache'
import { getDb } from '../lib/db'
import { isAdminControlUser } from '../lib/permissions'
import { normalizeBotUsername, telegramSigninConfigured, type TelegramSigninEnv } from '../lib/portalTelegramGate'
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
  const bot = normalizeBotUsername(env.PORTAL_TELEGRAM_BOT_USERNAME)
  if (!info) return { state: 'unreachable', bot }
  if (info.url !== webhookAddress(env)) return { state: info.url ? 'used_elsewhere' : 'not_connected', bot }
  const stored = await getDb(env).prepare('SELECT value FROM settings WHERE key = @key').get<{ value: string }>({ key: CONNECTED_AT_KEY })
  const since = stored?.value || null
  const failedAt = info.last_error_date ? portalNowIso(info.last_error_date * 1000) : null
  // Telegram keeps the last failure for ever; one from before the bot was connected is over.
  return { state: 'connected', bot, since, lastErrorAt: failedAt && (!since || failedAt > since) ? failedAt : null }
}

app.get('/', async (c) => c.json(await connection(c)))

// Answers how things stand afterwards, connected or not.
app.post('/connect', async (c) => {
  const env = c.env as TelegramSigninEnv
  const now = await connection(c)
  if (now.state === 'not_ready' || now.state === 'staff_bot' || now.state === 'used_elsewhere') return c.json(now)
  const me = await askTelegram<{ username?: string }>(env, 'getMe')
  if (!me) return c.json({ ...now, state: 'unreachable' })
  if (String(me.username).toLowerCase() !== String(now.bot).toLowerCase()) return c.json({ state: 'other_bot', bot: now.bot })
  const connected = await askTelegram<boolean>(env, 'setWebhook', {
    url: webhookAddress(env), secret_token: env.PORTAL_TELEGRAM_WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true,
  })
  if (!connected) return c.json({ ...now, state: 'unreachable' })
  await getDb(env).prepare(`INSERT INTO settings (key, value, updated_at) VALUES (@key, @value, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run({ key: CONNECTED_AT_KEY, value: portalNowIso() })
  await bumpVersions(env, ['settings'])
  const user = c.get('user')
  await audit(env, user.id, actorSnapshot(user), 'connect', 'portal_telegram', null, { bot: now.bot })
  return c.json(await connection(c))
})

export default app
