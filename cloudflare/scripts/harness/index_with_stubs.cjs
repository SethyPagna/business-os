'use strict'
// Loads the real src/index.ts with every route and middleware replaced, so a test can drive the Worker's own handlers
// (app.onError, /health) without a database. The libraries named in REAL are the real files.
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const ts = require('typescript')
const { Hono } = require('hono')

const SRC = path.resolve(__dirname, '..', '..', 'src')
const INDEX = path.join(SRC, 'index.ts')
const REAL = new Set(['./lib/d1DailyLimit', './lib/publicHostGate', './lib/cronRotation', './lib/adminDocumentIdentity'])
const harmless = new Proxy(function () {}, { get: (_t, key) => (key === 'then' ? undefined : harmless), apply: () => undefined })
const pass = async (_c, next) => next()

/** `routes` maps a route module name to a Hono app; `libs` overrides or adds exports of './lib/*'. */
function loadWorker({ routes = {}, libs = {} } = {}) {
  const originalLoad = Module._load
  const previous = require.extensions['.ts']
  require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: filename,
  }).outputText, filename)
  const stubs = {
    './lib/requestMetrics': { requestMetricsMiddleware: pass, runBackground: async (_e, _n, run) => run() },
    './lib/apiCacheHygiene': { apiCacheHygiene: pass },
    './lib/readSwitches': { readSwitchHeader: pass, readDataEpoch: async () => {} },
    './lib/callCounting': { callCountingMiddleware: pass },
    './lib/originGuard': { originGuard: pass },
    './lib/plainQueryNames': { plainQueryNames: pass },
    './lib/planPrime': { primePlan: pass, loadPlanGrant: async () => {} },
    './lib/readBudgetAdmission': { readBudgetAdmission: pass, governorAllowsBackground: async () => true },
    './lib/phoneMaskMiddleware': { phoneMaskResponses: pass },
    './lib/requestDefer': { runWithRequestDefer: (_w, run) => run(), deferRequestWork: async (work) => work() },
    './lib/coreInvariantsGate': { ensureCoreDataInvariantsForRequest: async () => {} },
    './lib/requestBodyGuard': { admitRequestBody: async () => null, smallBodyAccess: () => null },
    './lib/maintenance': { getMaintenance: async () => null, isMaintenanceGatedRequest: () => false },
    './lib/stockTransaction': { stockTransactionRefusal: () => null },
    './lib/productStockGuard': { productStockGuardError: () => null },
    './lib/pendingActions': { PendingActionIdempotencyError: class extends Error {} },
    './lib/reportMoneyPrecision': { ReportMoneyPrecisionError: class extends Error {}, reportMoneyHttpError: () => null },
    './lib/errorReporting': { reportError: async () => {} },
    './lib/buildStamp': { getBuildStamp: () => ({ revision: 'test' }) },
    './lib/db': { guardEnvDatabases: (env) => env },
  }
  for (const [name, exports] of Object.entries(libs)) stubs[name] = { ...stubs[name], ...exports }
  Module._load = function (request, parent, isMain) {
    if (parent?.filename !== INDEX || !request.startsWith('.')) return originalLoad.call(this, request, parent, isMain)
    if (request === './routes/sync') return { createSyncRoute: () => new Hono() }
    if (request === './routes/portalTelegram') return { __esModule: true, default: new Hono(), PORTAL_TELEGRAM_WEBHOOK_PATH: '/api/portal/telegram/webhook', portalTelegramWebhookGate: pass }
    if (request.startsWith('./routes/')) return { __esModule: true, default: routes[request.slice('./routes/'.length)] || new Hono() }
    if (REAL.has(request)) return originalLoad.call(this, path.join(SRC, `${request.slice(2)}.ts`), parent, isMain)
    return new Proxy({ __esModule: true, ...stubs[request] }, { get: (target, key) => (key in target ? target[key] : harmless) })
  }
  try {
    delete require.cache[INDEX]
    return require(INDEX).default
  } finally {
    Module._load = originalLoad
    require.extensions['.ts'] = previous
  }
}

module.exports = { loadWorker, SRC }
