import { Hono, type Context } from 'hono'
import { TrieRouter } from 'hono/router/trie-router'
import { frontDoor, hasAnswer } from './frontDoor'
import { getSessionUser, liveTags } from './lib/auth'
import { hasPermission, isAdminControlUser } from './lib/permissions'
import { admitRequestBody, SMALL_BODY_BYTES, MIGRATION_FINALIZE_BODY_BYTES, smallBodyAccess } from './lib/requestBodyGuard'
import { ensureCoreDataInvariantsForRequest } from './lib/coreInvariantsGate'
import { DATABASE_MOVE_REFUSAL, getMaintenance, isBranchCutoverOperatorPath, isDatabaseCopyOperatorPath, isMaintenanceGatedRequest } from './lib/maintenance'
import { stockTransactionRefusal } from './lib/stockTransaction'
import { reportError } from './lib/errorReporting'
import { serveUpload } from './lib/imageVariants'
import { ReportMoneyPrecisionError, reportMoneyHttpError } from './lib/reportMoneyPrecision'
import { productStockGuardError } from './lib/productStockGuard'
import { broadcastHubStub } from './durable-objects/broadcastHub'
import { originGuard } from './lib/originGuard'
import { plainQueryNames } from './lib/plainQueryNames'
import { publicEdgeLimit } from './lib/edgeLimit'
import { getBuildStamp } from './lib/buildStamp'
import { requestMetricsMiddleware, runBackground } from './lib/requestMetrics'
import './lib/readBudgetCount'
import { readBudgetAdmission } from './lib/readBudgetAdmission'
import { apiCacheHygiene } from './lib/apiCacheHygiene'
import { readDataEpoch, readSwitchHeader } from './lib/readSwitches'
import { primePlan } from './lib/planPrime'
import { callCountingMiddleware } from './lib/callCounting'
import { phoneMaskResponses } from './lib/phoneMaskMiddleware'
import { CRON_STATE_KEY } from './lib/cronRotation'
import { deferRequestWork, runWithRequestDefer } from './lib/requestDefer'
import { noteDatabaseUnreachable, noteServerError, raiseSystemAlarm } from './lib/systemAlarm'
// Installs the hook the storefront, Dashboard, core-data and stock-session code reach through (lib/buildShare.ts); nothing is imported from it.
import './lib/buildShare'
import { installReviewAlerts } from './lib/reviewAlertHook'
import { PendingActionIdempotencyError } from './lib/pendingActions'
import { d1DailyLimitBody } from './lib/d1DailyLimit'
import { databaseBlockedBody, databaseUnreachableBody } from './lib/d1DailyLimit'
import { getDb, guardEnvDatabases } from './lib/db'
// Also registers the DB_BACKEND selector that lib/db.ts reads.
import { databaseBackendRefusal } from './lib/sql/selectBackend'
import { hideDatabaseText } from './lib/sql/databaseText'
import { unknownOutcomeAnswer } from './lib/sql/lostAnswers'

export type Env = {
  DB: D1Database
  // Missing or empty: env.DB is D1. Exactly `libsql`: Turso, with both secrets below. Anything else is refused (lib/sql/selectBackend.ts).
  DB_BACKEND?: string
  TURSO_DB_URL?: string
  TURSO_AUTH_TOKEN?: string
  TURSO_PROTOCOL?: string
  // Optional second D1 holding ONLY the bulk import STAGING tables
  // (import_job_rows, import_job_source_rows) -- see lib/db.ts's D1Compat
  // .staging field. When bound (production), getDb(env).staging points here so
  // the hundreds of MB of regenerable per-row import staging never bloat the
  // operational DB; when absent (local dev, tests, any single-DB deployment),
  // staging transparently falls back to DB and behaviour is unchanged. Same
  // optional-binding-with-fallback pattern as BACKUP_QUEUE below.
  IMPORT_DB?: D1Database
  ASSETS: R2Bucket
  // The Workers static-asset binding (wrangler.toml [assets]) -- the built
  // frontend. Distinct from ASSETS above, which is the R2 bucket holding
  // UPLOADED files. Optional so a deployment or test harness without the
  // binding degrades to an explicit 503 on document routes instead of
  // failing to type-check the whole Worker.
  STATIC_ASSETS?: Fetcher
  CACHE: KVNamespace
  // Sentry DSN. Optional: absent means reporting is simply skipped, so a
  // local or misconfigured environment behaves exactly as before rather
  // than failing. Set in wrangler.toml [vars] -- a DSN is a public
  // ingest key by design, not a secret.
  SENTRY_DSN?: string
  // Analytics Engine. Optional: absent means recordAnalytics is a no-op, so
  // a local run behaves exactly as it did before the binding existed.
  Business_OS_Analytics?: AnalyticsEngineDataset
  // Cloudflare Images binding. Optional so a local run or a deploy predating
  // the binding degrades to "no server-side transform available" rather than
  // throwing -- lib/imagePipeline.ts falls through to the next provider.
  IMAGES?: ImagesBinding
  // Cloudinary, used only as the fallback once Cloudflare Images' monthly
  // transformations are spent. Absent means that rung of the ladder is
  // skipped -- see lib/imagePipeline.ts.
  CLOUDINARY_CLOUD_NAME?: string
  // Signed uploads: the secret lives in `wrangler secret`, never in [vars],
  // and nothing publicly writable is created on the Cloudinary side.
  CLOUDINARY_API_KEY?: string
  CLOUDINARY_API_SECRET?: string
  // Optional so the type tells the truth: a deployment whose config lost its
  // [[queues.producers]] block still runs, it just has no binding here. The
  // producers no longer touch these directly -- import work goes through
  // lib/queueDispatch.ts (queued when bound, inline when not) and image
  // normalization through lib/imageAudit.ts, which already checked.
  IMPORT_QUEUE?: Queue
  MEDIA_QUEUE?: Queue
  // Optional (wrangler.toml [[queues.producers]] binding) -- see
  // lib/backup.ts's createCloudflareBackup/continueCloudflareBackupAssetCopy
  // for the queue-driven full-asset-coverage backup path (Part 122).
  // Optional because the underlying Cloudflare queue has to be created
  // once by the account owner (`wrangler queues create
  // business-os-backup-assets`, see wrangler.toml's comment on that
  // consumer) before it can be bound -- accounts that haven't done that
  // yet fall back to createCloudflareBackup's pre-existing rotating-cursor
  // behavior instead of failing.
  BACKUP_QUEUE?: Queue
  SYNC_UPLOADS: DurableObjectNamespace
  BROADCAST_HUB: DurableObjectNamespace
  BUSINESS_OS_PUBLIC_URL: string
  // wrangler.toml [[ratelimits]]: per-network limit on cold storefront searches
  // (routes/portal.ts). Optional: absent means only the per-isolate cap applies.
  PORTAL_SEARCH_LIMITER?: RateLimit
  // wrangler.toml [version_metadata]: the deployed version's id keys the
  // storefront's edge cache entries. Optional: absent (local, tests) reads 'dev'.
  CF_VERSION_METADATA?: WorkerVersionMetadata
  // Secret (wrangler secret put BRANCH_CUTOVER_OPERATOR_TOKEN, 32+ characters) that switches on the branch-cutover
  // operator endpoints (routes/branchCutoverOperator.ts). Absent or shorter: the endpoints answer 404.
  BRANCH_CUTOVER_OPERATOR_TOKEN?: string
  // Secret (32+ characters) that switches on the database copy operator endpoints (routes/dbCopyOperator.ts). Absent or
  // shorter: they answer 404.
  DATABASE_COPY_OPERATOR_TOKEN?: string
  // A fresh, empty D1 database, bound only while copying back from Turso (lib/dbCopy.ts).
  DB_COPY_TARGET?: D1Database
  BUSINESS_OS_ADMIN_URL: string
  // Which Workers plan this deployment runs on: 'paid' (wrangler.toml) or
  // 'free' (wrangler.free.toml). Read ONLY by lib/planTier.ts, which turns
  // it into the limit table every plan-sensitive call site reads. Optional
  // and defaulting to 'paid' on purpose -- see that module's header for why
  // an unset value must never be treated as 'free', and why the tier is
  // never inferred from which bindings happen to be present.
  PLAN_TIER?: 'free' | 'paid'
  // The sellable product plan (basic, pro, max, ultra), read only by lib/productPlan.ts.
  // Unset means ultra, so a deployment without it behaves as it always did.
  PRODUCT_PLAN?: string
  // 'on' or 'watch' extends the plan to the features PRODUCT_PLAN alone does not refuse (lib/planGuardMap.ts).
  PLAN_ENFORCEMENT?: string
  // Set only for a shop connected to the plan console; its stored grant then decides (lib/planGrant.ts).
  PLAN_CONSOLE_URL?: string
  // This shop's id at the plan console. When set, a stored grant naming another shop is refused.
  PLAN_SHOP_ID?: string
  // Milliseconds a rotation of the data epoch waits before a maintenance hold is released (lib/dataEpoch.ts). Test worlds only.
  EPOCH_SETTLE_MS?: string
  // Slug (or public_id) of the one organization this deployment serves --
  // see routes/organizations.ts's getDefaultOrganization for why this is a
  // preference with a fallback rather than a hard requirement. Optional:
  // unset behaves exactly as before.
  BUSINESS_OS_ORGANIZATION_SLUG?: string
  // Display name for that same organization. Read by
  // lib/coreDataInvariants.ts, which used to hardcode 'Business OS' and
  // rewrite it on every run -- so renaming the org in the database was
  // silently undone. Optional: unset keeps the historical default.
  BUSINESS_OS_ORGANIZATION_NAME?: string
  // Secret (wrangler secret put APP_ENCRYPTION_KEY) encrypting AI provider
  // API keys, TOTP secrets and Google Drive tokens at rest. Optional only so
  // reads keep working: without it lib/secretCrypto.ts refuses every write
  // of a new secret (legacy plaintext values still read).
  APP_ENCRYPTION_KEY?: string
  // Secret (wrangler secret put PASSWORD_PEPPER; 64 random hex characters)
  // keying the HMAC that lib/passwordHash.ts applies before PBKDF2. Optional:
  // unset, hashes are written unpeppered and nobody is locked out. Once set
  // it must never change or be lost -- every peppered hash needs it. Kept out
  // of scripts/sync-secrets.cjs on purpose so a local .dev.vars value can
  // never overwrite it.
  PASSWORD_PEPPER?: string
  // Optional secret + var (wrangler secret put RESEND_API_KEY / a
  // RESEND_FROM_EMAIL var in wrangler.toml) used by lib/verification.ts to
  // email password-reset codes via Resend. Without both set, reset codes
  // are generated and stored but never actually emailed -- see
  // lib/verification.ts's sendCodeEmail() for the exact fallback behavior.
  RESEND_API_KEY?: string
  RESEND_FROM_EMAIL?: string
  // Telegram's bot API token. It is intentionally a Worker secret, never a
  // setting: chat IDs may be configured by an admin, but a bot token grants
  // control of the bot and must never be returned to the browser.
  TELEGRAM_BOT_TOKEN?: string
  // Google identity login (Sign in with Google) -- see lib/googleOauth.ts.
  // CLIENT_ID/REDIRECT_URI are plain vars (not secret); CLIENT_SECRET should
  // be set with `wrangler secret put GOOGLE_LOGIN_CLIENT_SECRET` in
  // production, but is accepted as a [vars] entry too since this
  // deployment's owner has opted to keep it alongside the others.
  GOOGLE_LOGIN_CLIENT_ID?: string
  GOOGLE_LOGIN_CLIENT_SECRET?: string
  GOOGLE_LOGIN_REDIRECT_URI?: string
  // HMAC secret for signing the Google OAuth `state` param. Falls back to
  // GOOGLE_LOGIN_CLIENT_SECRET if unset (see lib/googleOauth.ts).
  AUTH_SESSION_SECRET?: string
  // Dedicated secret for the login and Drive OAuth `state` HMAC; takes
  // precedence over AUTH_SESSION_SECRET and the client-secret fallback.
  OAUTH_STATE_SECRET?: string
  // Seed password for a first administrator, used only when no active
  // admin-role user and no user named 'admin' exist
  // (lib/coreDataInvariants.ts). Factory reset requires it (routes/system.ts).
  BUSINESS_OS_ADMIN_PASSWORD?: string
  // Google Drive OAuth (backup mirror) -- see lib/googleDrive.ts. Separate
  // OAuth client from the login one above, matching the legacy backend's
  // own separation of "sign-in with Google" vs "Drive sync" credentials.
  GOOGLE_DRIVE_CLIENT_ID?: string
  GOOGLE_DRIVE_CLIENT_SECRET?: string
  GOOGLE_DRIVE_REDIRECT_URI?: string
}

// What every address goes through, and the few addresses answered here. The files behind /api are named at the end and loaded when they are asked for;
// a request is answered by a copy of this app that also holds the files its address needs (appFor).
//
// The router is named: Hono's default first builds one that cannot hold these routes, throws it away and ends with this one,
// in every fresh copy of the Worker (scripts/test-route-table-pure.cjs).
const app = new Hono<{ Bindings: Env }>({ router: new TrieRouter() })

// Before everything: unusable database settings (lib/sql/selectBackend.ts) refuse every request with a 503. On the other
// backend a failure after a lost write is "outcome unknown" (lib/sql/lostAnswers.ts) and no answer carries database text
// (lib/sql/databaseText.ts). Without DB_BACKEND it only reads that one field.
app.use('*', async (c, next) => {
  if (!c.env.DB_BACKEND) return next()
  const refusal = databaseBackendRefusal(c.env)
  if (refusal) return refusal
  const unknown = await unknownOutcomeAnswer(c.req.method, c.req.path, c.req.header('cf-ray') || crypto.randomUUID(), next, () => c.res, () => c.req.json())
  if (unknown) c.res = unknown
  const hidden = await hideDatabaseText(c.res)
  if (hidden) c.res = hidden
})

// C3v2 A0: per-request D1/cache metrics (lib/requestMetrics.ts). First, so it
// wraps every /api/* middleware and handler below; adds no I/O to the request.
app.use('/api/*', requestMetricsMiddleware)

// Right behind the metrics wrapper so its after-next() code runs last for every /api/* response, errors and the maintenance 503 included (lib/apiCacheHygiene.ts).
app.use('/api/*', apiCacheHygiene)
app.use('/api/*', readSwitchHeader)
// Hangs the lazy call_counting resolver on this request's metrics; nothing is read unless a write route asks (lib/callCounting.ts).
// After readSwitchHeader, so the call_counting read happens inside the request's read-switch scope.
app.use('/api/*', callCountingMiddleware)

// Opens the request's waitUntil scope for lib code that has no Hono context (lib/requestDefer.ts); no ExecutionContext, no scope.
app.use('/api/*', async (c, next) => {
  let waitUntil: ((work: Promise<unknown>) => void) | null = null
  try { const ctx = c.executionCtx; waitUntil = (work) => ctx.waitUntil(work) } catch { /* no ExecutionContext */ }
  if (!waitUntil) return next()
  return runWithRequestDefer(waitUntil, () => next())
})
// A 500, thrown or returned by a route: the fifth of one part of the app is one Telegram message (lib/systemAlarm.ts). After the answer, never part of it.
app.use('/api/*', async (c, next) => {
  await next()
  if (c.res.status === 500) await deferRequestWork(() => noteServerError(c.env, c.req.path))
})
installReviewAlerts()

// Global safety net: most routes in this Worker (compat.ts, auth.ts, etc.)
// have no per-route try/catch. Without this, Hono's default behavior for
// any uncaught exception is to return the literal plain-text body
// "Internal Server Error" with status 500 -- which is exactly the string
// that was showing up verbatim in the frontend's "Write failed" toasts.
// This doesn't fix the underlying transient failures (see the retry added
// in lib/db.ts for that), but it guarantees every route -- including any
// added later without its own try/catch -- returns a consistent JSON body
// the frontend can actually parse and show a sane message for, instead of
// a bare string.
//
// A database that refuses is announced from here on every road, /ws included, so it asks the context itself for waitUntil:
// the scope above covers /api only, and work nobody waits for ends with the answer.
function announceDatabaseLimit(c: Context<{ Bindings: Env }>, daily: boolean): void {
  const announced = raiseSystemAlarm(c.env, { kind: 'database-limit', daily })
  try { c.executionCtx.waitUntil(announced) } catch { /* no ExecutionContext (a test) */ }
}

app.onError((error, c) => {
  const transactionRefusal = stockTransactionRefusal(error)
  if (transactionRefusal) return c.json({ success: false, ...transactionRefusal }, 503)
  // The account's D1 daily cap (Free plan) is not a bug: one stable 503 with the reset time, no raw message, no Sentry noise.
  const dailyLimit = d1DailyLimitBody(error)
  if (dailyLimit) {
    console.warn('[worker] D1 daily limit reached', dailyLimit.limit, c.req.method, c.req.path)
    announceDatabaseLimit(c, true)
    return c.json({ ...dailyLimit, error: 'The daily database limit was reached. It resets at 00:00 UTC.' }, 503, {
      'Retry-After': String(Math.max(1, Math.ceil((Date.parse(dailyLimit.resetsAt) - Date.now()) / 1000))),
    })
  }
  const blocked = databaseBlockedBody(error)
  if (blocked) {
    announceDatabaseLimit(c, false)
    return c.json(blocked, 503)
  }
  // A read the database did not answer. A write keeps the answer below: what it saved is not known.
  const unreachable = databaseUnreachableBody(error, c.req.method)
  if (unreachable) {
    console.warn('[worker] the database did not answer', c.req.method, c.req.path)
    const noted = noteDatabaseUnreachable(c.env)
    try { c.executionCtx.waitUntil(noted) } catch { /* no ExecutionContext (a test) */ }
    return c.json(unreachable, 503)
  }
  const stockRefusal = productStockGuardError(error)
  if (stockRefusal) return c.json({ success: false, error: stockRefusal.message, code: stockRefusal.code }, 409)
  if (error instanceof PendingActionIdempotencyError) return c.json({ success: false, error: error.message, code: error.code }, 409)
  if (error instanceof ReportMoneyPrecisionError) {
    const mapped = reportMoneyHttpError(error)
    return c.json({
      success: false,
      error: mapped.message,
      code: error.code,
    }, mapped.status)
  }
  console.error('[worker] unhandled error', c.req.method, c.req.path, error)
  // Reported through waitUntil, never awaited: the response must not wait on
  // a third-party POST, and on the free plan's 10ms CPU budget it must not
  // consume the request's own allowance. reportError never throws, so this
  // cannot turn one failure into two -- see lib/errorReporting.ts.
  //
  // c.req.path, not the full URL: a URL carries the query string, which is
  // where search terms and membership lookups live.
  c.executionCtx?.waitUntil(reportError(c.env.SENTRY_DSN, error, {
    source: 'worker',
    location: c.req.path,
    method: c.req.method,
    release: getBuildStamp().revision,
    // This handler's Hono context has no typed Variables, so `user` is
    // genuinely unavailable at this point.
    role: null,
  }))
  return c.json({
    success: false,
    error: 'Something went wrong processing that request. Please try again.',
  }, 500)
})

// The security headers of every answer, the gate that keeps staff addresses off the shop host, and the pages, build files, robots.txt, sitemap.xml and
// /health. Above everything that reads a body or the database.
app.route('/', frontDoor)
app.use('/api/*', originGuard) // F4: refuse cross-site writes before any body, seeding or DB work
app.use('/api/*', plainQueryNames)
app.use('/api/*', publicEdgeLimit) // a flood of strangers is refused before the session or any table is read
// Only Telegram itself gets past (routes/portalTelegram.ts), before any DB work.
app.use('/api/portal/telegram/webhook', async (c, next) => (await import('./routes/portalTelegram')).portalTelegramWebhookGate(c, next))

// Security headers must wrap every early response. Public small envelopes are
// admitted before even bootstrap/maintenance DB work. Other body classes are
// deliberately untouched; AI and screenshots are admitted inside portal gates.
app.use('*', async (c, next) => {
  if (smallBodyAccess(c.req.method, c.req.path) === 'public') {
    const rejection = await admitRequestBody(c, SMALL_BODY_BYTES)
    if (rejection) return rejection
  }
  return next()
})

// Fresh D1 databases need a default org/branch/roles/admin. Memoized per isolate;
// run after public body admission so rejected bodies cannot trigger seeding.
// /api/* only (G39 item 3): /uploads/*, /ws and /health need no seeded data
// and must not wait on D1 on a cold isolate. The stock-coverage scan inside
// it runs once per deployed build (lib/coreInvariantsGate.ts).
app.use('/api/*', async (c, next) => {
  await ensureCoreDataInvariantsForRequest(c.env)
  return next()
})

app.use('/api/*', async (c, next) => {
  if (isMaintenanceGatedRequest(c.req.method, c.req.path, 'branch-cutover')) {
    const maintenance = await getMaintenance(c.env)
    const operatorStep = maintenance?.mode === 'branch-cutover' && isBranchCutoverOperatorPath(c.req.path)
    const copyStep = maintenance?.mode === 'database-move' && isDatabaseCopyOperatorPath(c.req.path)
    if (maintenance && !operatorStep && isMaintenanceGatedRequest(c.req.method, c.req.path, maintenance.mode) && !copyStep) {
      // X-BOS-Epoch rides on this answer too (readSwitchHeader reads the memo): make sure the memo has the epoch, one shared statement per period.
      await readDataEpoch(c.env)
      return c.json({
        error: maintenance.mode === 'restore'
          ? 'A backup restore is in progress. The system is read-only until it finishes.'
          : maintenance.mode === 'database-move'
            ? DATABASE_MOVE_REFUSAL.error
            : 'Maintenance is in progress. The system is read-only until it finishes.',
        ...(maintenance.mode === 'database-move' ? { code: DATABASE_MOVE_REFUSAL.code } : {}),
        maintenance: maintenance.mode === 'restore'
          ? { mode: maintenance.mode, phase: maintenance.phase, startedAt: maintenance.startedAt }
          : { mode: maintenance.mode },
      }, 503)
    }
  }
  return next()
})

app.use('/api/*', primePlan)

// The daily allowance governor (lib/readBudgetAdmission.ts): with the read switch `governor` off this is `next()`; in shadow it records; in on a paused class is 429.
app.use('/api/*', readBudgetAdmission)

// Preserve the existing unauthenticated/backup-permission responses without
// consuming their bodies here (routes/backups.ts alone reads the restore type of POST /api/backups, within the same small limit, to record a
// refused restore). These are control envelopes, never backup contents.
// Body-dependent permission checks still run in the original handlers.
app.use('/api/*', async (c, next) => {
  if (smallBodyAccess(c.req.method, c.req.path) !== 'staff') return next()
  const user = await getSessionUser(c)
  if (!user) return next()
  if (c.req.path === '/api/auth/devices/sessions/revoke-user' && !isAdminControlUser(user)) return next()
  if (c.req.path.startsWith('/api/backups')) {
    if (!hasPermission(user, 'backup')) return next()
    if (c.req.path === '/api/backups/maintenance/clear' && !hasPermission(user, 'backup_restore')) return next()
  }
  const finalize = c.req.path === '/api/system/finalize-migration'
  if (finalize && !hasPermission(user, 'backup_restore')) return next()
  const rejection = await admitRequestBody(c, finalize ? MIGRATION_FINALIZE_BODY_BYTES : SMALL_BODY_BYTES)
  if (rejection) return rejection
  return next()
})

// T10 fallback drain (lib/telegram.ts, "HOW IT IS SCHEDULED"): a shift
// overview whose queue send was unavailable is sent by the next API read
// after it falls due. Background work shares the invocation's D1 allowance,
// so writes keep their budget for committing stock and recording receipts.
// The every-5-minutes cron (CRON_TELEGRAM) is the backstop for a quiet shop.
// Nearly every look finds nothing: the code that decides, writes and sends is loaded only when an overview is waiting.
async function sendWaitingOverviews(env: Env, now: number): Promise<void> {
  const waiting = await getDb(env).prepare("SELECT send_key FROM telegram_scheduled_sends WHERE status = 'pending' AND due_at <= @now LIMIT 1").get({ now: new Date(now).toISOString() })
    .catch((error) => { if (!/no such table/i.test(String(error))) throw error }) // before migration 0194, as in lib/telegram.ts
  if (waiting) await (await import('./lib/telegram')).drainDueTelegramShiftOverviews(env, now)
}
const SHIFT_OVERVIEW_DRAIN_INTERVAL_MS = 20_000
let lastShiftOverviewDrainMs = 0
app.use('/api/*', async (c, next) => {
  await next()
  if (c.req.method !== 'GET') return
  const now = Date.now()
  if (now - lastShiftOverviewDrainMs < SHIFT_OVERVIEW_DRAIN_INTERVAL_MS) return
  lastShiftOverviewDrainMs = now
  // Everything inside the async body, so no failure of the drain -- not even
  // a synchronous one -- can reach the response that has already been built.
  const drain = (async () => {
    try { await runBackground(c.env, 'telegram-drain', () => sendWaitingOverviews(c.env, now)) } catch (error) { console.error('[telegram] overview drain failed', error) }
  })()
  try { c.executionCtx.waitUntil(drain) } catch { void drain }
})

// For a watcher outside: /health answers without the database, this one does not. One primary-key read of the row the
// 15-minute cron writes on every visit, so its age says that the database answers and that the timed jobs run.
// Public, so only yes or no leaves it, and each isolate reads at most twice a minute. The ANSWER is kept, never the
// pending read: a promise belongs to the request that made it (6.0.1048 review B1).
const READY_KEEP_MS = 30_000
const READY_WAIT_MS = 5_000
let readiness: { at: number; ready: boolean } | null = null

async function readReadiness(env: Env): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const read = async () => {
    const row = await getDb(env).prepare("SELECT updated_at >= datetime('now', '-30 minutes') AS fresh FROM settings WHERE key = @key").get<{ fresh: number }>({ key: CRON_STATE_KEY })
    return Number(row?.fresh) === 1
  }
  const tooLate = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), READY_WAIT_MS) })
  try {
    return await Promise.race([read(), tooLate])
  } catch {
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

app.get('/health/ready', async (c) => {
  const now = Date.now()
  let ready = readiness?.ready
  if (ready === undefined || now - readiness!.at >= READY_KEEP_MS) {
    // Claimed before the read, so callers that come meanwhile answer with the last result instead of reading too.
    if (readiness) readiness.at = now
    ready = await readReadiness(c.env)
    readiness = { at: now, ready }
  }
  return c.json({ status: ready ? 'ready' : 'not ready' }, ready ? 200 : 503, { 'Cache-Control': 'no-store' })
})

// A full phone number leaves the Worker only for a signed-in staff session (lib/phoneAccess.ts canSeeFullPhones). Last of
// the /api/* middleware and ahead of every route, so each c.json below is projected, cache hits and errors included.
app.use('/api/*', phoneMaskResponses)

// Proxies straight into the BroadcastHub Durable Object -- one shared fan-out
// point for every connected client, regardless of which isolate/edge
// location accepted the original upgrade. Previously this route handled
// the WebSocket entirely inside the isolate (accept/ping-pong only, no
// server-initiated push); routes that write data now call broadcast() from
// durable-objects/broadcastHub.ts to push a live update to every open tab.
app.get('/ws', async (c) => {
  if (c.req.header('Upgrade') !== 'websocket') {
    return c.text('Expected WebSocket upgrade', 426)
  }
  // Session-gate the live event bus. Without this, ANY anonymous client could
  // upgrade and then receive every `sync:update` broadcast frame -- a
  // mutation-metadata side-channel (entity ids, changed-setting key names,
  // brand renames, deleted-row ids across every channel). The browser client
  // only ever opens this with a staff session and already treats close code
  // 4001 as "invalid_session, stop reconnecting" (frontend/src/api/websocket.ts);
  // that gate was intended but never ported to the Worker. Refuse an
  // unauthenticated upgrade by completing the handshake and immediately closing
  // 4001, so the client surfaces "sign in again" instead of reconnect-storming
  // on a generic 1006 failure. The public storefront never opens /ws.
  const user = await getSessionUser(c)
  if (!user) {
    const pair = new WebSocketPair()
    const server = pair[1]
    server.accept()
    server.close(4001, 'invalid_session')
    return new Response(null, { status: 101, webSocket: pair[0] })
  }
  const tags = new URLSearchParams((await liveTags(c, user.id)).map((tag) => ['tag', tag]))
  return broadcastHubStub(c.env).fetch(new Request(`https://broadcast-hub.internal/ws?${tags}`, c.req.raw))
})

// Public: serves uploaded files straight from R2. Unauthenticated by design
// -- this mirrors backend/server.ts's GET /uploads/* route, which is also
// public (uploaded product/promotion images need to load on the public
// portal without a login). Access control happens at upload/delete time
// (files.ts requires auth), not at read time.
//
// serveUpload (lib/imageVariants.ts) is the variant-aware entry point: a plain
// path is served exactly as serveObject always did, and `/uploads/_v/w<W>/<name>`
// is the persisted w<W> thumbnail of `<name>`, falling back to the original
// (short max-age) while no variant exists -- never a 404 for a real image.
app.get('/uploads/*', async (c) => {
  return serveUpload(c.env, c.req.path, c.req.raw, c.executionCtx)
})

// The files behind /api, in the order they are asked. Each is loaded with the first request for an address below its own, so that a fresh copy of the
// Worker reads only what is asked of it. A file that stands at /api itself also names the words it answers (/api/customers is contacts.ts).
// A new file gets a line here, or is imported and mounted on `app` above. A word nobody named still works: it is looked for in every file at /api.
type RouteFile = { at: string; words: string[]; load: () => Promise<Hono<any>> }
const files: RouteFile[] = []
const late = (at: string, load: () => Promise<{ default: Hono<any> }>, ...words: string[]) => { files.push({ at, words, load: async () => (await load()).default }) }

late('/api/internal/branch-cutover', () => import('./routes/branchCutoverOperator'))
late('/api/internal/database-copy', () => import('./routes/dbCopyOperator'))
late('/api/settings', () => import('./routes/settings'))
late('/api/products', () => import('./routes/products'))
late('/api/products', () => import('./routes/productCost'))
late('/api/portal', () => import('./routes/portal'))
late('/api/portal', () => import('./routes/portalTelegram')) // after portal.ts: its credential guard and no-store rule run first
late('/api/portal-members', () => import('./routes/portalMembers'))
late('/api/portal-telegram', () => import('./routes/portalTelegramSetup'))
late('/api/sales', () => import('./routes/sales'))
late('/api/auth', () => import('./routes/auth'))
late('/api/auth/devices', () => import('./routes/devices'))
late('/api/files', () => import('./routes/files'))
late('/api/branches', () => import('./routes/branches'))
late('/api/promotions', () => import('./routes/promotions'))
late('/api/backups', () => import('./routes/backups'))
late('/api', () => import('./routes/lookups'), 'categories', 'units')
late('/api', () => import('./routes/contacts'), 'customers', 'suppliers', 'delivery-contacts')
late('/api/inventory', () => import('./routes/inventory'))
late('/api/inventory-checks/products', () => import('./routes/inventoryCheckProducts'))
late('/api/inventory-checks', () => import('./routes/inventoryChecks'))
late('/api/inventory/fast-stock-in', () => import('./routes/stockInCommit'))
late('/api/inventory/clear', () => import('./routes/stockClear'))
late('/api/inventory/unsorted-losses', () => import('./routes/lossSorting'))
late('/api/ai', () => import('./routes/ai'))
late('/api/import-jobs', () => import('./routes/importJobs'))
late('/api/returns', () => import('./routes/returns'))
// Ahead of system.ts: the stored daily sales totals rebuild is its own file; every other /api/system path falls through.
late('/api/system/sales-daily', () => import('./routes/salesDaily'))
late('/api/system', () => import('./routes/system'))
late('/api/notifications', () => import('./routes/notifications'))
late('/api/organizations', () => import('./routes/organizations'))
late('/api/action-history', () => import('./routes/actionHistory'))
late('/api/runtime', () => import('./routes/runtime'))
late('/api/notes', () => import('./routes/notes'))
late('/api/batches', () => import('./routes/batches'))
late('/api/shifts', () => import('./routes/shifts'))
// Ahead of fees.ts: the label and type catalogs and the sale-linked list answer first; every other request falls through.
late('/api/fees', () => import('./routes/feesCatalog'))
late('/api/fees', () => import('./routes/fees'))
late('/api/reports', () => import('./routes/reports'))
late('/api/telegram', () => import('./routes/telegram'))
late('/api/review', () => import('./routes/reviewQueue'))
late('/api/pos', () => import('./routes/pos'))
late('/api', () => import('./routes/users'), 'users', 'roles')
late('/api', () => import('./routes/compat'), 'dashboard', 'analytics', 'system', 'transfers', 'categories', 'units', 'customers', 'suppliers', 'delivery-contacts', 'inventory', 'notifications', 'returns', 'import-jobs')
late('/api/sync', async () => ({ default: (await import('./routes/sync')).createSyncRoute() }))

// `app` with some of the files, once per copy of the Worker. Only the finished app is kept: a promise belongs to the request that made it, and one that
// is cancelled would leave every later request waiting.
const areas = new Map([['', app]])
async function areaOf(wanted: RouteFile[]): Promise<typeof app> {
  const key = wanted.map((file) => files.indexOf(file)).join()
  const ready = areas.get(key)
  if (ready) return ready
  const area = new Hono<{ Bindings: Env }>({ router: new TrieRouter() })
  for (const { method, path, handler } of app.routes) area.on(method, path, handler)
  area.onError(app['errorHandler'])
  try {
    const loaded = await Promise.all(wanted.map((file) => file.load()))
    loaded.forEach((routes, place) => area.route(wanted[place].at, routes))
    areas.set(key, area)
  } catch (error) {
    // Answered and reported by onError, and not kept: the next request asks for the file again. A file whose own code fails goes on failing
    // in this copy of the Worker, because the runtime and the bundle both remember that.
    area.all('/api/:address{.+}', () => { throw error }) // not '*': hasAnswer takes that for a middleware
  }
  return area
}

async function appFor(request: Request): Promise<typeof app> {
  const path = app.getPath(request), word = path.split('/')[2]
  const near = files.filter(({ at }) => path === at || path.startsWith(`${at}/`))
  const area = await areaOf(near.filter(({ words }) => !words.length || words.includes(word)))
  return hasAnswer(area, request) ? area : areaOf(near)
}

export { SyncUploadSession } from './durable-objects/syncUploadSession'
export { BroadcastHub } from './durable-objects/broadcastHub'

export default {
  // Every database the Worker touches is wrapped here, so no path (raw env.DB included) can send a statement that replaces a product_batches row (lib/db.ts guardD1).
  fetch: async (request: Request, env: Env, ctx: ExecutionContext) => (await appFor(request)).fetch(request, guardEnvDatabases(env), ctx),
  queue: async (batch: MessageBatch<unknown>, env: Env) => (await import('./jobs')).default.queue(batch, env),
  scheduled: async (controller: ScheduledController, env: Env, ctx: ExecutionContext) => (await import('./jobs')).default.scheduled(controller, env, ctx),
}
