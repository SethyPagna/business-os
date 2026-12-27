import { Hono, type Next } from 'hono'
import { getDb } from '../../src/lib/db'
import { hasEncryptionKey } from '../../src/lib/secretCrypto'
import { network, refuse, type ConsoleContext, type ConsoleEnv, type Session } from './env'
import { planView, saveDraft } from './plans'
import { approveRequest, refuseRequest, shopList } from './shops'
import { signIn } from './signin'
import { openSetupHash, setupConfirm, setupStart } from './setup'
import { csrfToken, endSession, requireSession } from './session'

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
}
const MAX_BODY_BYTES = 8 * 1024
export const WORKER_MARKER = 'flexos-console'

const app = new Hono<{ Bindings: ConsoleEnv; Variables: { requestId: string; session: Session } }>()

async function securityHeaders(c: ConsoleContext, next: Next) {
  c.set('requestId', crypto.randomUUID().slice(0, 8))
  await next()
  const response = new Response(c.res.body, c.res)
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.headers.set(name, value)
  c.res = undefined
  c.res = response
}

// A flood is turned away here, before any database read.
async function edgeLimit(c: ConsoleContext, next: Next) {
  const limiter = c.env.CONSOLE_LIMITER
  if (limiter && (c.req.path === '/setup' || c.req.path.startsWith('/api/'))) {
    const allowed = await limiter.limit({ key: network(c) }).then((r) => r.success, () => true)
    if (!allowed) return refuse(c, 429, 'too_many_attempts', { retryAfterSeconds: 60 })
  }
  return next()
}

// Every write must come from the console's own page. A sibling site under the same parent
// domain counts as "same-site" to a browser, so only the exact origin passes.
async function ownPageWrites(c: ConsoleContext, next: Next) {
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return next()
  const site = c.req.header('sec-fetch-site')
  if (c.req.header('origin') !== new URL(c.req.url).origin || (site !== undefined && site !== 'same-origin')) {
    return refuse(c, 403, 'cross_origin_write_refused')
  }
  return next()
}

app.use('*', securityHeaders)
app.use('*', edgeLimit)
app.use('*', ownPageWrites)

app.onError((error, c) => {
  const context = c as unknown as ConsoleContext
  console.error(`[console] ${context.get('requestId')}`, error)
  return refuse(context, 500, 'server_error')
})
app.notFound((c) => refuse(c as unknown as ConsoleContext, 404, 'not_found'))

const asset = (c: ConsoleContext, file: string) => c.env.ASSETS.fetch(new Request(new URL(`/${file}`, c.req.url)))

app.get('/', (c) => c.redirect('/signin', 302))
app.get('/console-id.txt', (c) => c.text(WORKER_MARKER))
app.get('/signin', (c) => asset(c, 'signin.html'))
app.get('/home', (c) => asset(c, 'home.html'))
app.get('/plans', (c) => asset(c, 'plans.html'))
app.get('/setup', async (c) => {
  if (await openSetupHash(c.env)) return asset(c, 'setup.html')
  // Still "not found", but a person reads why.
  const page = await asset(c, 'closed.html')
  return new Response(page.body, { status: 404, headers: page.headers })
})
app.get('/app.js', (c) => asset(c, 'app.js'))
app.get('/text.js', (c) => asset(c, 'text.js'))
app.get('/app.css', (c) => asset(c, 'app.css'))
app.get('/shops', (c) => asset(c, 'shops.html'))
app.get('/shops.js', (c) => asset(c, 'shops.js'))
app.get('/shops.css', (c) => asset(c, 'shops.css'))

type Handler = (c: ConsoleContext, body: Record<string, unknown>) => Promise<Response>

// A route that takes a small JSON object.
function json(handler: Handler) {
  return async (c: ConsoleContext) => {
    if (!(c.req.header('content-type') || '').toLowerCase().startsWith('application/json')) return refuse(c, 415, 'bad_request')
    if (Number(c.req.header('content-length') || 0) > MAX_BODY_BYTES) return refuse(c, 413, 'bad_request')
    const raw = await c.req.text()
    if (raw.length > MAX_BODY_BYTES) return refuse(c, 413, 'bad_request')
    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch (_) {
      return refuse(c, 400, 'bad_request')
    }
    if (!body || typeof body !== 'object') return refuse(c, 400, 'bad_request')
    return handler(c, body as Record<string, unknown>)
  }
}

// The routes a signed-out browser may post to. Both machine secrets must exist, or nothing is accepted.
function open(handler: Handler) {
  const accept = json(handler)
  return async (c: ConsoleContext) => {
    if (!hasEncryptionKey(c.env.APP_ENCRYPTION_KEY) || String(c.env.PASSWORD_PEPPER || '').trim().length < 32) {
      return refuse(c, 503, 'not_configured')
    }
    return accept(c)
  }
}

app.get('/api/plans', requireSession, planView)
app.post('/api/plans/draft', requireSession, json(saveDraft))
app.get('/api/shops', requireSession, shopList)
app.post('/api/shop-requests/:id/approve', requireSession, json(approveRequest))
app.post('/api/shop-requests/:id/refuse', requireSession, json(refuseRequest))

app.post('/api/signin', open(signIn))
app.post('/api/setup/start', open(setupStart))
app.post('/api/setup/confirm', open(setupConfirm))

app.get('/api/me', requireSession, async (c) => {
  const owner = await getDb(c.env).prepare('SELECT username, failed_tries FROM owner_account WHERE id = 1').get<{ username: string; failed_tries: number }>()
  const session = c.get('session')
  return c.json({ username: owner?.username || '', failedTries: session.failedBefore + (owner?.failed_tries || 0), token: await csrfToken(session.token) })
})

// The page calls this while the owner is using it; one hour without it ends the session.
app.post('/api/session/touch', requireSession, async (c) => {
  await getDb(c.env).prepare('UPDATE sessions SET last_used_at = @now WHERE id = @id').run({ now: Date.now(), id: c.get('session').id })
  return c.json({ ok: true })
})
app.post('/api/signout', requireSession, async (c) => {
  await endSession(c, false)
  return c.json({ ok: true })
})
app.post('/api/signout-all', requireSession, async (c) => {
  await endSession(c, true)
  return c.json({ ok: true })
})

export default app
