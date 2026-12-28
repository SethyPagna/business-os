'use strict'
// The REAL routes/portal.ts (transpiled, optionally with deliberate source breakages) over real SQLite with every migration applied, for the pure tests that compare
// two forms of one public read. Only the plumbing around the reads (auth, cache, uploads, sessions, rate limits) is stubbed; the search tail, the family paging and the promotion SQL are the real modules.
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const assert = require('node:assert/strict')
const ts = require('typescript')
const moneyPrecision = require('../../src/lib/moneyPrecision.ts')
const { openDb } = require('./d1compat.cjs')
const { loadAll } = require('./load_migrations.cjs')
const { seedStockFixture } = require('./seed-stock-fixture.cjs')

const root = path.join(__dirname, '..', '..')
const SRC = path.join(root, 'src')

function transpile(relPath, patches) {
  const sourcePath = path.join(SRC, relPath)
  let source = fs.readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n')
  for (const patch of patches.filter((p) => p.file === relPath)) {
    const found = source.split(patch.from).length - 1
    assert.equal(found, patch.count || 1, `mutant anchor in ${relPath} occurs ${found} times: ${patch.from.slice(0, 80)}`)
    source = source.split(patch.from).join(patch.to)
  }
  return ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: sourcePath }).outputText
}

function loadReal(relPath, requireOverrides = {}, patches = []) {
  const outputText = transpile(relPath, patches)
  const sourcePath = path.join(SRC, relPath)
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (['./moneyPrecision', '../lib/moneyPrecision', './moneyPrecision.ts', '../lib/moneyPrecision.ts'].includes(request)) return moneyPrecision
    if (request in requireOverrides) return requireOverrides[request]
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    const moduleObj = { exports: {} }
    new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(moduleObj.exports, require, moduleObj, sourcePath, path.dirname(sourcePath))
    return moduleObj.exports
  } finally {
    Module._load = originalLoad
  }
}

// A db whose prepared and batched statements are recorded, so a test can prove which statement form a request ran.
function recordingDb(db, log) {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => { log.push(sql); return target.prepare(sql) }
      if (prop === 'batch') return (statements) => { for (const s of statements) if (s && s.sql) log.push(s.sql); return target.batch(statements) }
      const value = target[prop]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function openPortalWorld() {
  const db = openDb(loadAll())
  const raw = db.db
  const searchMatch = loadReal('lib/searchMatch.ts')
  const baseDeps = {
    searchMatch,
    productSearchQuery: loadReal('lib/productSearchQuery.ts', { './searchMatch': searchMatch, './productStockGuard': require('./product_stock_guard.cjs') }),
    familyPagination: loadReal('lib/familyPagination.ts'),
    promotionRulesSql: loadReal('lib/promotionRulesSql.ts', { './promotionRules': loadReal('lib/promotionRules.ts', { './businessDateWindow': loadReal('lib/businessDateWindow.ts') }), './businessDateWindow': loadReal('lib/businessDateWindow.ts') }),
  }
  const fakeEnv = { DB: db, ASSETS: null, CACHE: { get: async () => null, put: async () => {} } }
  const fakeExecutionCtx = { waitUntil: (p) => { if (p && p.catch) p.catch(() => {}) }, passThroughOnException: () => {} }

  // One portal route instance. `patches` are deliberate source breakages ({ file, from, to, count }); `log` receives every statement the request runs.
  function loadPortal({ patches = [], log = [] } = {}) {
    const dbForRoute = recordingDb(db, log)
    const searchMatchPatched = patches.some((p) => p.file === 'lib/searchMatch.ts')
    const searchMatchForRoute = searchMatchPatched ? loadReal('lib/searchMatch.ts', {}, patches) : searchMatch
    const productSearchQueryForRoute = searchMatchPatched || patches.some((p) => p.file === 'lib/productSearchQuery.ts')
      ? loadReal('lib/productSearchQuery.ts', { './searchMatch': searchMatchForRoute, './productStockGuard': require('./product_stock_guard.cjs') }, patches)
      : baseDeps.productSearchQuery
    const portalRoute = loadReal('routes/portal.ts', {
      '../lib/loyaltyEligibility': loadReal('lib/loyaltyEligibility.ts'),
      '../lib/actorSnapshot': loadReal('lib/actorSnapshot.ts'),
      '../lib/anonymousCustomer': loadReal('lib/anonymousCustomer.ts'),
      '../lib/requestBodyGuard': loadReal('lib/requestBodyGuard.ts'),
      '../lib/db': { getDb: () => dbForRoute },
      '../lib/sqlBinding': loadReal('lib/sqlBinding.ts'),
      '../lib/lowStockSettings': loadReal('lib/lowStockSettings.ts', { './db': { getDb: () => dbForRoute } }),
      '../lib/familyPagination': patches.some((p) => p.file === 'lib/familyPagination.ts') ? loadReal('lib/familyPagination.ts', {}, patches) : baseDeps.familyPagination,
      '../lib/searchMatch': searchMatchForRoute,
      '../lib/productSearchQuery': productSearchQueryForRoute,
      '../lib/promotionRulesSql': baseDeps.promotionRulesSql,
      '../lib/cache': { isUnsafeVersion: () => false, deploymentId: () => 'dev', cachedJsonResponse: async (_req, _ctx, _version, _ttl, producer) => producer(), getVersionWithFallback: async () => '0', getVersionsWithFallback: async (_env, namespaces) => namespaces.map(() => '0'), bumpVersion: async () => {} },
      '../lib/auth': { requireAuth: async (c, next) => next() },
      '../lib/permissions': { hasPermission: () => true },
      '../lib/audit': { audit: async () => {} },
      '../lib/readSwitches': { readDataEpoch: async () => 'a'.repeat(32), readSwitch: async () => false },
      '../lib/websiteList': {},
      '../lib/imageAudit': { enqueueImageNormalization: async () => {} },
      '../lib/rateLimit': { checkRateLimit: async () => ({ allowed: true }), getClientIp: () => '127.0.0.1', getClientNetworkKey: () => '127.0.0.1', peekRateLimit: async () => ({ allowed: true, retryAfterSeconds: 0 }), recordRateLimitEvent: async () => {}, releaseRateLimitSlot: async () => {} },
      '../lib/planTier': { getPlanLimits: () => ({ portalAiDailyMax: 100, portalAiVisitorDailyMax: 10 }) },
      '../lib/productPlan': { planHasFeature: () => true },
      '../lib/businessDateWindow': { ...loadReal('lib/businessDateWindow.ts'), businessToday: () => '2026-01-01' },
      '../lib/portalAbuseKey': loadReal('lib/portalAbuseKey.ts'),
      '../lib/safeLinkUrl': loadReal('lib/safeLinkUrl.ts'),
      '../lib/portalText': loadReal('lib/portalText.ts'),
      '../lib/portalSocialAccountsStore': loadReal('lib/portalSocialAccountsStore.ts', { './portalSocialAccounts': loadReal('lib/portalSocialAccounts.ts') }),
      '../lib/portalImagePrivacy': loadReal('lib/portalImagePrivacy.ts'),
      '../lib/portalAccounts': { signupPortalAccount: async () => ({ ok: false }), signinPortalAccount: async () => ({ ok: false }) },
      '../lib/portalSession': { createPortalSessionReplacingPresented: async () => ({ token: '', expiresAt: '' }), createPortalSession: async () => ({ token: '', expiresAt: '' }), setPortalCookie: () => {}, clearPortalCookie: () => {}, revokePortalSession: async () => {}, getPortalAccount: async () => null },
      '../lib/portalTelegramGate': { telegramSigninConfigured: async () => false },
      '../lib/portalAuthLockout': { getPortalLockoutState: async () => ({ locked: false, failedCount: 0, retryAfterSeconds: 0 }), recordPortalFailure: async () => ({ locked: false, failedCount: 0, retryAfterSeconds: 0 }), clearPortalLockout: async () => {} },
      '../lib/phone': { canonicalizePhone: (v) => String(v || '').replace(/[^0-9]/g, '') || null },
      '../lib/fileAssets': { buildUniqueStoredName: (name) => name },
      '../lib/media': { sanitizeMediaList: (list) => list },
      '../lib/uploadSecurity': { detectBufferKind: () => null },
      '../lib/r2': { serveObject: async () => new Response(null, { status: 404 }) },
      '../durable-objects/broadcastHub': { broadcast: async () => {} },
      '../lib/portalAi': { generatePortalAiResponse: async () => ({}), getPortalAiUsageStatus: () => ({}), listPortalAiProviderDisclosures: () => [] },
      '../lib/importImageMatch': { MAX_IMAGES_PER_PRODUCT: 3, ADMIN_MAX_IMAGES_PER_PRODUCT: 5 },
    }, patches)
    return portalRoute
  }

  async function get(portalRoute, url) {
    const res = await portalRoute.default.request(url, { method: 'GET' }, fakeEnv, fakeExecutionCtx)
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  return { db, raw, searchMatch, loadPortal, get, seedStockFixture: (seed) => seedStockFixture(raw, seed) }
}

module.exports = { openPortalWorld }
