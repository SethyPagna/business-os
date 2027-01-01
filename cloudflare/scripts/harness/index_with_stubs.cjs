'use strict'
// Loads the real src/index.ts with every route and middleware replaced, so a test can drive the Worker's own handlers
// (app.onError, /health) without a database. The files named in REAL are the real ones.
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { Hono } = require('hono')

const SRC = path.resolve(__dirname, '..', '..', 'src')
const REAL = new Set(['./frontDoor', './lib/d1DailyLimit', './lib/cronRotation'])
const harmless = new Proxy(function () {}, { get: (_t, key) => (key === 'then' ? undefined : harmless), apply: () => undefined })
const pass = async (_c, next) => next()
const compiled = (file) => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: file,
}).outputText

/** `routes` maps a route module name to a Hono app; `libs` overrides or adds exports of './lib/*'. */
function loadWorker({ routes = {}, libs = {} } = {}) {
  const stubs = {
    './lib/requestMetrics': { requestMetricsMiddleware: pass, runBackground: async (_e, _n, run) => run() },
    './lib/apiCacheHygiene': { apiCacheHygiene: pass },
    './lib/readSwitches': { readSwitchHeader: pass, readDataEpoch: async () => {} },
    './lib/callCounting': { callCountingMiddleware: pass },
    './lib/originGuard': { originGuard: pass },
    './lib/plainQueryNames': { plainQueryNames: pass },
    './lib/edgeLimit': { publicEdgeLimit: pass },
    './lib/planPrime': { primePlan: pass },
    './lib/readBudgetAdmission': { readBudgetAdmission: pass },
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
  // Also for the files index.ts loads later, when a request asks for them.
  const load = (request) => {
    if (!request.startsWith('.')) return require(request)
    if (request === './routes/sync') return { createSyncRoute: () => new Hono() }
    if (request === './routes/portalTelegram') return { __esModule: true, default: new Hono(), portalTelegramWebhookGate: pass }
    if (request.startsWith('./routes/')) return { __esModule: true, default: routes[request.slice('./routes/'.length)] || new Hono() }
    if (REAL.has(request)) return real(path.join(SRC, `${request.slice(2)}.ts`))
    return new Proxy({ __esModule: true, ...stubs[request] }, { get: (target, key) => (key in target ? target[key] : harmless) })
  }
  const run = (file, requireFrom) => {
    const module = { exports: {} }
    new Function('exports', 'require', 'module', compiled(file))(module.exports, requireFrom, module)
    return module.exports
  }
  const real = (file) => run(file, (request) => (request.startsWith('.') ? real(path.resolve(path.dirname(file), `${request}.ts`)) : require(request)))
  return run(path.join(SRC, 'index.ts'), load).default
}

module.exports = { loadWorker, SRC }
