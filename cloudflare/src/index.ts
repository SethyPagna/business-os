import { Hono, type Context } from 'hono'
import { TrieRouter } from 'hono/router/trie-router'
import settingsRoute from './routes/settings'
import productsRoute from './routes/products'
import productCostRoute from './routes/productCost'
import portalRoute from './routes/portal'
import portalMembersRoute from './routes/portalMembers'
import portalTelegramRoute, { PORTAL_TELEGRAM_WEBHOOK_PATH, portalTelegramWebhookGate } from './routes/portalTelegram'
import portalTelegramSetupRoute from './routes/portalTelegramSetup'
import salesRoute from './routes/sales'
import authRoute from './routes/auth'
import filesRoute from './routes/files'
import branchesRoute from './routes/branches'
import promotionsRoute from './routes/promotions'
import backupsRoute from './routes/backups'
import lookupsRoute from './routes/lookups'
import contactsRoute from './routes/contacts'
import inventoryRoute from './routes/inventory'
import inventoryChecksRoute from './routes/inventoryChecks'
import inventoryCheckProductsRoute from './routes/inventoryCheckProducts'
import stockInCommitRoute from './routes/stockInCommit'
import stockClearRoute from './routes/stockClear'
import lossSortingRoute from './routes/lossSorting'
import compatRoute from './routes/compat'
import aiRoute from './routes/ai'
import importJobsRoute from './routes/importJobs'
import returnsRoute from './routes/returns'
import systemRoute from './routes/system'
import salesDailyRoute from './routes/salesDaily'
import notificationsRoute from './routes/notifications'
import organizationsRoute from './routes/organizations'
import actionHistoryRoute from './routes/actionHistory'
import runtimeRoute from './routes/runtime'
import usersRoute from './routes/users'
import devicesRoute from './routes/devices'
import notesRoute from './routes/notes'
import batchesRoute from './routes/batches'
import shiftsRoute from './routes/shifts'
import feesRoute from './routes/fees'
import feesCatalogRoute from './routes/feesCatalog'
import reportsRoute from './routes/reports'
import telegramRoute from './routes/telegram'
import reviewQueueRoute from './routes/reviewQueue'
import posRoute from './routes/pos'
import { createSyncRoute } from './routes/sync'
import { getSessionUser, liveTags } from './lib/auth'
import { hasPermission, isAdminControlUser } from './lib/permissions'
import { admitRequestBody, SMALL_BODY_BYTES, MIGRATION_FINALIZE_BODY_BYTES, smallBodyAccess } from './lib/requestBodyGuard'
import { ensureCoreDataInvariantsForRequest } from './lib/coreInvariantsGate'
import { DATABASE_MOVE_REFUSAL, getMaintenance, isBranchCutoverOperatorPath, isDatabaseCopyOperatorPath, isMaintenanceGatedRequest } from './lib/maintenance'
import databaseCopyOperatorRoute from './routes/dbCopyOperator'
import { stockTransactionRefusal } from './lib/stockTransaction'
import branchCutoverOperatorRoute from './routes/branchCutoverOperator'
import { reportError } from './lib/errorReporting'
import { serveUpload } from './lib/imageVariants'
import { handleImportQueue, handleImportDeadLetterQueue, handleMediaQueue, handleBackupQueue } from './queue'
import { deliverTelegramShiftOverview, deliverTelegramShiftReport, drainDueTelegramShiftOverviews, isShiftOverviewQueueMessage, isShiftReportQueueMessage } from './lib/telegram'
import { maybeRunScheduledBackup } from './lib/backup'
import { pickHeavyStepIndex, scheduledBackupNightOf } from './lib/backupSchedule'
import { getPlanLimits } from './lib/planTier'
import { planHasFeature } from './lib/productPlan'
import { driveSyncHasNewBackup, driveSyncScheduleDue, recordDriveSyncError } from './lib/googleDrive'
import { checkDriveSyncAuthorizer } from './lib/driveSyncAuthority'
import { enqueueDriveSyncJob } from './lib/driveSyncQueue'
import { maybeRunScheduledAuditLogRetention } from './lib/audit'
import { maybeRunScheduledImportRetention, cleanOrphanImportStaging } from './lib/importRetention'
import { sweepStaleImportIncomingFiles } from './lib/importIncomingFiles'
import { maybeRunScheduledImageAudit } from './lib/imageAudit'
import { maybeRunScheduledEphemeralRetention, EPHEMERAL_RETENTION_GROUPS } from './lib/ephemeralRetention'
import { runSalesDailyRecompute, runSalesDailyReconcile } from './lib/salesDailyCron'
import { reapStalledImportJobs } from './routes/importJobs'
import { ReportMoneyPrecisionError, reportMoneyHttpError } from './lib/reportMoneyPrecision'
import { productStockGuardError } from './lib/productStockGuard'
import { ADMIN_DOCUMENT_REWRITES, APP_DOCUMENT_ROUTES, shouldRewriteAdminDocument } from './lib/adminDocumentIdentity'
import { robotsTxt, sitemapXml } from './lib/publicSeo'
import { broadcastHubStub } from './durable-objects/broadcastHub'
import { originGuard } from './lib/originGuard'
import { plainQueryNames } from './lib/plainQueryNames'
import { getBuildStamp } from './lib/buildStamp'
import { isBlockedOnStorefrontHost } from './lib/publicHostGate'
import { requestMetricsMiddleware, runBackground } from './lib/requestMetrics'
import './lib/readBudgetCount'
import { governorAllowsBackground, readBudgetAdmission } from './lib/readBudgetAdmission'
import { apiCacheHygiene } from './lib/apiCacheHygiene'
import { readDataEpoch, readSwitchHeader } from './lib/readSwitches'
import { loadPlanGrant, primePlan } from './lib/planPrime'
import { callCountingMiddleware } from './lib/callCounting'
import { phoneMaskResponses } from './lib/phoneMaskMiddleware'
import { CRON_HEAVY, CRON_ROTATION, CRON_STATE_KEY, CRON_TELEGRAM, UNGATED_STEP_MIN_INTERVAL_MS } from './lib/cronRotation'
import type { RotationStep } from './lib/cronRotation'
import { runScheduledDriveSyncStep } from './lib/driveSyncCron'
import { dispatchCron } from './lib/cronDispatch'
import { settingsRotationStore } from './lib/cronRotationStore'
import { deferRequestWork, runWithRequestDefer } from './lib/requestDefer'
import { alarmForBackupVisit, alarmForCronVisit, alarmForDailyLimit, alarmForMonth, DAILY_JOB_QUIET_MINUTES, noteDatabaseUnreachable, noteServerError, raiseSystemAlarm, refreshAlarmTarget } from './lib/systemAlarm'
import { sendReadsLine } from './lib/readsLine'
// Installs the hook the storefront, Dashboard, core-data and stock-session code reach through (lib/buildShare.ts); nothing is imported from it.
import './lib/buildShare'
import { installReviewAlerts } from './lib/reviewAlert'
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

// Baseline security headers on every response. Previously none of these
// were set at all -- the app relied entirely on Cloudflare's own edge
// defaults. These are conservative (won't break the SPA/API split this
// Worker serves) rather than a maximally strict CSP, since a wrong CSP
// directive here would silently break the admin app or public portal in
// production with no easy local repro:
// - X-Content-Type-Options: stops browsers from MIME-sniffing an
//   uploaded/served asset into executing as something it isn't.
// - Referrer-Policy: avoids leaking full internal URLs (which can contain
//   membership numbers, org paths) to third-party origins on outbound
//   links/images.
// - Permissions-Policy: opts out of browser features this app never
//   needs, at zero functional cost -- EXCEPT camera, which stays allowed
//   for same-origin use only (`self`). This app's barcode/RFID scanning
//   flow (cameraPolicy.ts, BarcodeScannerModal.tsx, cameraPermission.ts)
//   genuinely calls getUserMedia for the camera; blocking it here would
//   have silently broken that feature in production with no console error
//   pointing at this file.
// - Strict-Transport-Security: Cloudflare already terminates TLS and this
//   app has no non-HTTPS routes, so HSTS is a safe, standard addition.
// - X-Frame-Options is deliberately NOT set to DENY/SAMEORIGIN here for
//   the admin app: `/uploads/*` also serves through this Worker and other
//   deployments occasionally need to preview an uploaded receipt/image in
//   a modal iframe from the same origin, which SAMEORIGIN would already
//   allow anyway -- so it's set to SAMEORIGIN rather than left unset,
//   which is the safe middle ground (blocks third-party framing/
//   clickjacking, doesn't block the app's own same-origin usage).
app.use('*', async (c, next) => {
  await next()
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('X-Frame-Options', 'SAMEORIGIN')
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  c.header('Permissions-Policy', 'geolocation=(), microphone=(), camera=(self), payment=(), usb=()')
  c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
})
// G38 P0: the public site never shows admin -- on the shop host only the
// storefront's own API answers; staff endpoints and the live-update socket are
// 404 there (lib/publicHostGate.ts). Before any body, seeding or DB work.
app.use('*', async (c, next) => {
  if (isBlockedOnStorefrontHost(c.req.url)) return c.json({ error: 'Not found' }, 404)
  return next()
})
app.use('/api/*', originGuard) // F4: refuse cross-site writes before any body, seeding or DB work
app.use('/api/*', plainQueryNames)
app.use(PORTAL_TELEGRAM_WEBHOOK_PATH, portalTelegramWebhookGate) // only Telegram itself gets past, before any DB work

// G4: the app document itself, for the SPA routes wrangler.toml's
// run_worker_first sends here.
//
// One built index.html serves both hosts with a storefront-first <head> and
// an inline script that swaps in the admin identity before first paint. On
// iOS that script is not always early enough: Add to Home Screen can read the
// raw HTML, so installing the ADMIN app could produce a home-screen icon
// called Leang Beauty pointing at the storefront manifest. Rewriting the tags
// here means the bytes iOS reads are already correct, on every SPA route
// someone can be sitting on when they install, without touching index.html or
// the storefront host.
//
// Registered ABOVE the body-guard/seeding middleware on purpose: a static
// document must not carry a D1 bootstrap, and Hono runs matched handlers in
// registration order, so this terminal handler keeps the security headers set
// above and skips everything below. Anything it cannot rewrite -- a 304, a
// non-HTML response, the storefront host -- is passed through untouched.
const APP_DOCUMENT_CACHE_CONTROL = 'public, max-age=0, must-revalidate'

async function serveAppDocument(c: Context<{ Bindings: Env }>): Promise<Response> {
  const assets = c.env.STATIC_ASSETS
  // Only reachable if run_worker_first routes a document here on a deployment
  // whose [assets] block has no binding; say so instead of serving a 404 page.
  if (!assets) return c.text('Static assets are not bound to this Worker deployment.', 503)

  let response = await assets.fetch(c.req.raw)
  // Workers Assets normalises an app document with a redirect of its own:
  // /index.html answers 301 -> / (html_handling). Passing that redirect
  // through is what blanked the app on Sep 17. The service worker
  // precaches /index.html, the Cache API stores the response with its
  // `redirected` flag set, and serving a redirected response to a
  // NAVIGATION request is a network error by spec -- the owner saw "the
  // response served by the service worker has redirections" and a blank
  // page that survived every reload, because the poison was in the cache.
  // Following it here means no client can store a redirected app document
  // in the first place. One hop only, same origin only.
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location')
    const origin = new URL(c.req.url).origin
    const target = location ? new URL(location, c.req.url) : null
    if (target && target.origin === origin) {
      response = await assets.fetch(new Request(target.toString(), c.req.raw))
    }
  }
  const shouldRewrite = shouldRewriteAdminDocument({
    hostname: new URL(c.req.url).hostname,
    method: c.req.method,
    accept: c.req.header('accept'),
    contentType: response.headers.get('content-type'),
    ok: response.ok,
  })
  // The storefront, a HEAD probe, a 304, an error page: returned exactly as
  // the asset layer produced it, with no body handling at all.
  if (!shouldRewrite) return response

  // Everything from here on is best-effort identity polish. The document
  // itself must never depend on it: before this handler existed the asset
  // layer answered these routes on its own, and a throw here would turn the
  // storefront's front page into Hono's JSON 500. So any failure in the
  // rewrite set-up hands back the asset response exactly as produced.
  try {
    return rewriteAdminDocument(response)
  } catch {
    return response
  }
}

function rewriteAdminDocument(response: Response): Response {
  const headers = new Headers(response.headers)
  // The rewritten body has a different length, and the asset layer already
  // set one for the original.
  headers.delete('content-length')
  // Mirrors frontend/public/_headers for '/' and '/index.html'. Set here
  // explicitly because this response is produced by the Worker rather than by
  // the asset layer that applies that file; the pure test fails if the two
  // ever disagree. It matters at deploy time: a client still running the old
  // build revalidates its navigation instead of replaying a cached shell, and
  // so picks up this rewritten document.
  headers.set('Cache-Control', APP_DOCUMENT_CACHE_CONTROL)

  // STREAMED, never buffered: on the free plan this handler has 10 ms of CPU,
  // and HTMLRewriter parses the document as it passes through instead of
  // materialising it. It also cannot touch the inline bootstrap script, which
  // names the same URLs inside quoted selectors -- those are text, not tags.
  let rewriter = new HTMLRewriter()
  for (const rule of ADMIN_DOCUMENT_REWRITES) rewriter = rewriter.on(rule.selector, { element: rule.element })
  return rewriter.transform(new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  }))
}

// GET and HEAD: run_worker_first hands this Worker every method on these
// paths, and a HEAD that fell through to Hono's 404 would report the app's
// own pages as missing.
for (const route of APP_DOCUMENT_ROUTES) app.on(['GET', 'HEAD'], route, serveAppDocument)

// Sep 17 outage. [assets] sets not_found_handling = "single-page-application",
// which is right for app ROUTES and catastrophic for hashed build chunks: a
// deploy replaces /assets/*, and any client still holding an older shell --
// a service worker serves its cached index.html, and iOS keeps a PWA shell
// for days -- asks for a chunk that no longer exists and gets index.html back
// with status 200. The browser refuses to parse HTML as a module, the page
// stays blank, and every recovery path the app has (the worker's
// recoverStaleShell, utils/chunkReloadGuard.ts) is written against a 404 that
// never arrives. So this prefix is served by the Worker and a miss is an
// honest 404. Costs one Worker invocation per uncached chunk; the asset
// layer's own immutable Cache-Control is passed through untouched, so a
// warm client still pays nothing.
app.on(['GET', 'HEAD'], '/assets/*', async (c) => {
  const assets = c.env.STATIC_ASSETS
  if (!assets) return c.text('Static assets are not bound to this Worker deployment.', 503)
  const response = await assets.fetch(c.req.raw)
  const contentType = String(response.headers.get('content-type') || '').toLowerCase()
  // The fallback document is the ONLY thing that arrives here as HTML: no
  // real build asset is text/html. Anything else -- a 304, a range response,
  // an error from the asset layer -- is passed through exactly as produced.
  if (response.ok && contentType.includes('text/html')) {
    return c.text('Not found', 404, { 'Cache-Control': 'no-store' })
  }
  return response
})

// P3-L3 (E): robots.txt and sitemap.xml, split by host (lib/publicSeo.ts).
// The storefront is indexable and points at a minimal sitemap; the admin
// host answers "Disallow: /" and has no sitemap. Registered here, above the
// D1 middleware, for the same reason as the document handler: a crawler's
// probe must never cost a database round trip. Both paths are in
// run_worker_first (wrangler.toml and wrangler.free.toml) or the asset
// layer would answer them with the SPA document instead.
const PUBLIC_SEO_CACHE_CONTROL = 'public, max-age=3600'
app.on(['GET', 'HEAD'], '/robots.txt', (c) => {
  const url = new URL(c.req.url)
  return c.text(robotsTxt(url.hostname, url.origin), 200, { 'Cache-Control': PUBLIC_SEO_CACHE_CONTROL })
})
app.on(['GET', 'HEAD'], '/sitemap.xml', (c) => {
  const url = new URL(c.req.url)
  const body = sitemapXml(url.hostname, url.origin)
  if (body === null) return c.notFound()
  return c.body(body, 200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': PUBLIC_SEO_CACHE_CONTROL })
})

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
    try { await runBackground(c.env, 'telegram-drain', () => drainDueTelegramShiftOverviews(c.env, now)) } catch (error) { console.error('[telegram] overview drain failed', error) }
  })()
  try { c.executionCtx.waitUntil(drain) } catch { void drain }
})

app.get('/health', (c) => c.json({ status: 'ok', version: 'cloudflare-portal-bootstrap-20260728', time: new Date().toISOString() }))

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

app.route('/api/internal/branch-cutover', branchCutoverOperatorRoute)
app.route('/api/internal/database-copy', databaseCopyOperatorRoute)
app.route('/api/settings', settingsRoute)
app.route('/api/products', productsRoute)
app.route('/api/products', productCostRoute)
app.route('/api/portal', portalRoute)
app.route('/api/portal', portalTelegramRoute) // after portalRoute: its credential guard and no-store rule run first
app.route('/api/portal-members', portalMembersRoute)
app.route('/api/portal-telegram', portalTelegramSetupRoute)
app.route('/api/sales', salesRoute)
app.route('/api/auth', authRoute)
app.route('/api/auth/devices', devicesRoute)
app.route('/api/files', filesRoute)
app.route('/api/branches', branchesRoute)
app.route('/api/promotions', promotionsRoute)
app.route('/api/backups', backupsRoute)
app.route('/api', lookupsRoute)
app.route('/api', contactsRoute)
app.route('/api/inventory', inventoryRoute)
app.route('/api/inventory-checks/products', inventoryCheckProductsRoute)
app.route('/api/inventory-checks', inventoryChecksRoute)
app.route('/api/inventory/fast-stock-in', stockInCommitRoute)
app.route('/api/inventory/clear', stockClearRoute)
app.route('/api/inventory/unsorted-losses', lossSortingRoute)
app.route('/api/ai', aiRoute)
app.route('/api/import-jobs', importJobsRoute)
app.route('/api/returns', returnsRoute)
// Ahead of systemRoute: the stored daily sales totals rebuild is its own file (routes/salesDaily.ts); every other /api/system path falls through.
app.route('/api/system/sales-daily', salesDailyRoute)
app.route('/api/system', systemRoute)
app.route('/api/notifications', notificationsRoute)
app.route('/api/organizations', organizationsRoute)
app.route('/api/action-history', actionHistoryRoute)
app.route('/api/runtime', runtimeRoute)
app.route('/api/notes', notesRoute)
app.route('/api/batches', batchesRoute)
app.route('/api/shifts', shiftsRoute)
// Ahead of feesRoute: the label and type catalogs and the sale-linked list answer first; every other request falls through.
app.route('/api/fees', feesCatalogRoute)
app.route('/api/fees', feesRoute)
app.route('/api/reports', reportsRoute)
app.route('/api/telegram', telegramRoute)
app.route('/api/review', reviewQueueRoute)
app.route('/api/pos', posRoute)
app.route('/api', usersRoute)
app.route('/api', compatRoute)
app.route('/api/sync', createSyncRoute())

export { SyncUploadSession } from './durable-objects/syncUploadSession'
export { BroadcastHub } from './durable-objects/broadcastHub'

/**
 * The rotation, in order. Order matters only where noted: stalled imports are
 * reaped before the import retention that prunes them. Each entry is one
 * bounded job; the heavy ones keep their own interval gates and answer
 * `{ skipped }` cheaply when not due. The ids are the health-row keys
 * (GET /api/runtime/cron-health) -- renaming one restarts its history.
 */
export function cronRotationSteps(env: Env, label: (name: string, step: () => Promise<unknown>) => () => Promise<unknown>): RotationStep[] {
  const step = (id: string, run: () => Promise<unknown>, minIntervalMs?: number): RotationStep => ({ id, run: label(id, run), ...(minIntervalMs ? { minIntervalMs } : {}) })
  return [
    step('drive-sync', () => runScheduledDriveSyncStep({
      inPlan: () => planHasFeature(env, 'gdrive'),
      scheduleDue: () => driveSyncScheduleDue(env),
      hasNewBackup: () => driveSyncHasNewBackup(env),
      authorize: () => checkDriveSyncAuthorizer(env),
      recordError: async (message) => {
        await recordDriveSyncError(env, message)
        await raiseSystemAlarm(env, { kind: 'job', job: 'drive-copy' }, { quietMinutes: DAILY_JOB_QUIET_MINUTES })
      },
      enqueue: () => enqueueDriveSyncJob(env, 'scheduled'),
    })),
    step('audit-log-retention', () => maybeRunScheduledAuditLogRetention(env)),
    step('reap-stalled-imports', () => reapStalledImportJobs(env), UNGATED_STEP_MIN_INTERVAL_MS),
    step('import-retention', () => maybeRunScheduledImportRetention(env)),
    step('import-incoming-sweep', () => sweepStaleImportIncomingFiles(env), UNGATED_STEP_MIN_INTERVAL_MS),
    step('orphan-staging-cleanup', () => cleanOrphanImportStaging(env, { apply: true }), UNGATED_STEP_MIN_INTERVAL_MS),
    ...EPHEMERAL_RETENTION_GROUPS.map((group) => step(`ephemeral-retention:${group}`, () => maybeRunScheduledEphemeralRetention(env, group))),
    // The stored daily sales totals (read switch `sales_daily`; OFF answers { skipped } after one switch read): recompute the dirty past days, then the nightly
    // reconcile against the raw records, which quarantines and alerts on a mismatch. Last in the rotation: both are optional to the business.
    // The only background extras the daily allowance governor pauses so far (lib/readBudgetAdmission.ts governorAllowsBackground, the 70% stage).
    step('sales-daily-recompute', async () => ((await governorAllowsBackground(env)) ? runSalesDailyRecompute(env) : { skipped: 'daily-limit' })),
    step('sales-daily-reconcile', async () => ((await governorAllowsBackground(env)) ? runSalesDailyReconcile(env) : { skipped: 'daily-limit' }), getPlanLimits(env).salesDailyReconcileMinIntervalSeconds * 1000),
  ]
}

/**
 * The CPU-heavy steps, on their OWN trigger (CRON_HEAVY, every 3 hours, i.e.
 * hourly-or-slower). Cloudflare gives a cron trigger up to 15 minutes of CPU
 * on Paid when its interval is 1 hour or more (in practice the [limits] cpu_ms
 * cap in wrangler.toml, 5 minutes), but only 30 seconds when it is more
 * frequent (wall time is 15 minutes either way); a full D1 backup and image
 * reprocessing must keep the larger budget, so they cannot ride the 15-minute
 * rotation. Same rule as the rotation: ONE step per invocation, cursor in
 * settings under its own key, so on Free (10 ms) they still never share an
 * invocation.
 *
 * Which step a tick runs is NOT the cursor's alternation any more: the backup
 * is daily after close (owner 12 Nov 2026), so lib/backupSchedule.ts's
 * pickHeavyStepIndex runs it on the first tick at or after the close hour of
 * each Cambodia business date (22:17 local, with the default close hour 21) and
 * every other tick runs the image audit, held to its old 6 h cadence by its own
 * minimum interval. Image audit last: it is the only one optional to the business.
 */
export function cronHeavySteps(env: Env, label: (name: string, step: () => Promise<unknown>) => () => Promise<unknown>): RotationStep[] {
  const step = (id: string, run: () => Promise<unknown>, minIntervalMs?: number): RotationStep => ({ id, run: label(id, run), ...(minIntervalMs ? { minIntervalMs } : {}) })
  // Failed or killed visits already counted tonight, handed to the backup so it can add the failed sets it sees in R2.
  let priorFailuresTonight = 0
  const backup = step('backup', () => maybeRunScheduledBackup(env, Date.now(), undefined, priorFailuresTonight))
  return [
    // maybeRunScheduledBackup answers `incomplete: true` while tonight's set is still copying (or ended failed/partial):
    // runRotationTick then keeps the visit healthy but does not record okAt, so the lane re-selects the backup step on the
    // next heavy tick, which retries only if R2 shows no finalized set.
    {
      ...backup,
      run: async () => {
        const result = await backup.run()
        await alarmForBackupVisit(env, result)
        return result
      },
      attemptWindow: (nowMs) => scheduledBackupNightOf(nowMs, getPlanLimits(env).scheduledBackupAfterHourLocal),
      onClaim: (info) => { priorFailuresTonight = info.windowFailures },
      requiresState: true,
    },
    step('image-audit', () => maybeRunScheduledImageAudit(env), UNGATED_STEP_MIN_INTERVAL_MS),
  ]
}

export default {
  // Every database the Worker touches is wrapped here, so no path (raw env.DB included) can send a statement that replaces a product_batches row (lib/db.ts guardD1).
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, guardEnvDatabases(env), ctx),
  // Cloudflare routes a queue message batch here based on which queue it
  // came from (wrangler.toml's [[queues.consumers]] entries), not by name
  // collision -- both consumers are declared, so we dispatch on the queue's
  // own name off the batch itself.
  async queue(batch: MessageBatch<unknown>, rawEnv: Env): Promise<void> {
    const env = guardEnvDatabases(rawEnv)
    if (rawEnv.DB_BACKEND && databaseBackendRefusal(rawEnv)) {
      console.error('[queue] the database settings are unusable; the batch is retried')
      // Every refusal uses up one of the queue's few retries, so the wait grows (to the 12-hour maximum). After a bad
      // setting is corrected, jobs still "queued" may need queuing again.
      const attempts = Math.max(1, ...batch.messages.map((message) => message.attempts || 1))
      batch.retryAll({ delaySeconds: Math.min(43200, 600 * 4 ** (attempts - 1)) })
      return
    }
    await loadPlanGrant(env)
    // Counted like a timed job (lib/requestMetrics.ts): an import writes more rows than a day of selling.
    if (batch.queue === 'business-os-import') {
      await runBackground(env, 'queue:import', () => handleImportQueue(batch as MessageBatch<{ jobId: string; kind: 'analyze' | 'apply' | 'bulk-delete' }>, env))
    } else if (batch.queue === 'business-os-import-dlq') {
      await handleImportDeadLetterQueue(batch as MessageBatch<{ jobId: string; kind: 'analyze' | 'apply' | 'bulk-delete' }>, env)
    } else if (batch.queue === 'business-os-media') {
      await handleMediaQueue(batch as MessageBatch<{ assetKey: string; kind: 'optimize-video' | 'optimize-image' }>, env)
    } else if (batch.queue === 'business-os-backup-assets') {
      // T10's delayed shift overview rides the backup queue (bound on both
      // plans, so no new queue has to exist before a deploy). Its messages
      // are taken out here; everything else goes to handleBackupQueue as
      // before, which reads nothing off the batch but `messages`. A message
      // is acknowledged whatever the outcome: the send row in D1 is the
      // record, and a retry is the drain's job, never a second delivery.
      const overviews = batch.messages.filter((message) => isShiftOverviewQueueMessage(message.body))
      for (const message of overviews) {
        try {
          const outcome = await deliverTelegramShiftOverview(env, (message.body as { key: string }).key)
          if (outcome === 'not-due') message.retry({ delaySeconds: 30 })
          else message.ack()
        } catch (error) {
          console.error('[telegram] overview queue delivery failed; the drain will pick it up', error)
          message.ack()
        }
      }
      // The shift report (0305) is its own send, taken out the same way: it is delivered here, in an invocation of its own, so
      // its ~40 reads never spend the 50 calls of the till's request that wrote the shift. Acknowledged whatever the outcome:
      // the row in D1 is the record, and the cron drain picks up what never got claimed.
      const reports = batch.messages.filter((message) => isShiftReportQueueMessage(message.body))
      for (const message of reports) {
        try { await deliverTelegramShiftReport(env, (message.body as { key: string }).key) } catch (error) {
          console.error('[telegram] shift report queue delivery failed; the cron drain will pick it up', error)
        }
        message.ack()
      }
      if (overviews.length + reports.length === batch.messages.length) return
      // Nothing of ours in the batch: the batch goes through untouched.
      const backupBatch = overviews.length || reports.length
        ? { queue: batch.queue, messages: batch.messages.filter((message) => !isShiftOverviewQueueMessage(message.body) && !isShiftReportQueueMessage(message.body)) } as unknown as MessageBatch<unknown>
        : batch
      await handleBackupQueue(backupBatch as MessageBatch<
        | { kind: 'backup-continue'; backupName: string; nextIndex: number }
        | { kind: 'drive-sync'; jobId: string }
        | { kind: 'drive-restore-stage'; jobId: string }
      >, env)
    }
  },
  async scheduled(controller: ScheduledController, rawEnv: Env, ctx: ExecutionContext): Promise<void> {
    const env = guardEnvDatabases(rawEnv)
    if (rawEnv.DB_BACKEND && databaseBackendRefusal(rawEnv)) {
      console.error('[scheduled] the database settings are unusable; nothing ran')
      return
    }
    ctx.waitUntil((async () => {
      // Restore maintenance: skip the whole tick. A scheduled backup taken
      // DURING a restore would snapshot the half-restored database as if it
      // were a good state; the sweeps behind it write too. The next tick runs
      // normally once maintenance clears.
      if (await getMaintenance(env)) return
      await loadPlanGrant(env)

      // ONE job per invocation (lib/cronRotation.ts). This handler used to run
      // about ten steps in a single invocation; a cron invocation has the same
      // CPU budget as a request (10 ms on Free) and a Worker killed for CPU
      // cannot be caught, so everything behind the step that ran out -- the
      // retention and pruning sweeps -- silently never ran. Now:
      //   - CRON_TELEGRAM fires every few minutes and only drains due
      //     Telegram shift overviews, so a scheduled summary is never waiting
      //     behind retention or a backup;
      //   - CRON_HEAVY runs the next CPU-heavy step (full backup, image audit)
      //     from its own hourly-or-slower trigger, so Paid keeps the
      //     CPU budget those need (up to the cpu_ms cap; a trigger under 1 hour
      //     gets only 30 seconds);
      //   - CRON_ROTATION (and any other expression, e.g. the old 6-hourly
      //     trigger during a rollout) runs the NEXT rotation step, chosen by a
      //     cursor saved in settings before the step starts.
      const label = (name: string, step: () => Promise<unknown>) => async () => {
        try {
          return await runBackground(env, `cron:${name}`, step)
        } catch (error) {
          console.error(`[scheduled] ${name} failed`, (error as Error)?.message || error)
          throw error
        }
      }
      // Where to send an alarm on the day the database does not answer. Before the heavy step, which may be cut off.
      if (controller?.cron === CRON_HEAVY) await refreshAlarmTarget(env)
      if (controller?.cron === CRON_ROTATION) await alarmForDailyLimit(env)
      // The visit that tries the daily line does nothing else (Free: 50 database calls a visit); a shift overview that is due waits for the next one, 5 minutes later.
      if (controller?.cron === CRON_TELEGRAM && await sendReadsLine(env, controller.scheduledTime ?? Date.now())) return
      if (controller?.cron === CRON_TELEGRAM) await alarmForMonth(env, controller.scheduledTime ?? Date.now())
      const visit = await dispatchCron(controller?.cron, controller?.scheduledTime ?? Date.now(), {
        // The backstop for a shift overview nothing else has sent (the request
        // path drains too, but only while someone is using the app).
        drainTelegram: label('telegram-shift-overview', () => drainDueTelegramShiftOverviews(env, Date.now(), { limit: 10, sweepStale: true })),
        heavySteps: () => cronHeavySteps(env, label),
        heavySelect: (steps, state, nowMs) => pickHeavyStepIndex(steps, state, nowMs, getPlanLimits(env).scheduledBackupAfterHourLocal, getPlanLimits(env).scheduledBackupMaxAttemptsPerDay, getPlanLimits(env).scheduledBackupCopyPollGapMinutes * 60 * 1000),
        rotationSteps: () => cronRotationSteps(env, label),
        storeFor: (key) => settingsRotationStore(env, key),
      })
      await alarmForCronVisit(env, visit)
    })())
  },
}
