'use strict'
// The app's own pages on the full-size made-up shop on Turso (rehearsal step r5): for each request the trips, the rows and
// Turso's own time, asked twice in a row. The real app answers, in workerd on this machine, so the distance does not count:
// the time held against a limit is Turso's own time plus 5 ms a trip.
// Written are only a role, an administrator, a sign-in, the switches the shop runs with, and the sales at the end.
const path = require('node:path')
const { randomBytes } = require('node:crypto')
const { Miniflare, Log, LogLevel, Response: MiniflareResponse } = require('miniflare')
const { getShapes } = require('../read-budget/shapes.cjs')
const { writeShapes } = require('../read-budget/writes.cjs')
const { answerOf } = require('./measure.cjs')

const ROOT = path.resolve(__dirname, '..', '..')

/** Most milliseconds a request may take. */
const LIMITS = { till: 1000, page: 2000, report: 8000 }
const TRIP_MS = 5

/** The read switches the shop runs with. */
const SWITCHES = { ic_simple: 'on', ic_wired: 'on', ic_lot_counts: 'on', report_atomic: 'on', report_atomic_long: 'on', catalog_ranked_scope: 'on', products_typed_order_js: 'on', ledger_filter_sets: 'on', web_list: 'on', list_walk: 'on', governor: 'shadow:0.1' }

/** Ids of read-budget/shapes.cjs, in the order asked: what the shop needs most comes first, what reads most comes last. */
const PAGES = {
  till: ['auth-me', 'system-bootstrap', 'settings', 'products-bootstrap-pos-first-load', 'products-search-pos-page-name-asc-family-metadata-0', 'products-search-pos-text', 'products-search-products-barcode',
    'products-filters-pos-scoped', 'batches-picker-lots', 'customers-search', 'customers-phone-search', 'shifts-current', 'returns-receipt-lookup'],
  page: ['notifications-summary-bell', 'dashboard-startup-today', 'dashboard-stock-alerts', 'products-search-products-text-serum', 'products-search-products-category-filter', 'products-stock-in-sessions',
    'products-stock-ledger', 'products-possible-duplicates-conflicts', 'products-id-detail-report-30d', 'inventory-products-search-default', 'inventory-bootstrap', 'inventory-movements-default',
    'sales-list-today', 'sales-list-30d', 'sales-list-search-all-time', 'sales-list-receipt-search', 'sales-stats-strip-30d', 'returns-list', 'customers-list', 'suppliers-list', 'fees-list', 'shifts-list',
    'branches-id-stock', 'system-audit-logs-records', 'inventory-checks-sessions', 'inventory-checks-products-search', 'inventory-checks-products-all-time-name-page-check-default'],
  report: ['dashboard-startup-30d', 'dashboard-startup-365d', 'reports-overview-30d', 'reports-overview-all-time', 'reports-grouped-by-product-30d', 'reports-grouped-by-product-365d', 'sales-stats-whole-day-365d',
    'sales-daily-report', 'sales-export-30d', 'customers-reports-ar-invoices', 'suppliers-reports-stock-in-invoices'],
}
/** The third start of r5: what the second did not reach. */
const LAST = { till: ['shifts-current'], page: ['notifications-summary-bell'] }

/** The second part of r5: what the till needs, often enough to see how much one answer differs from the next, and what was over its limit. */
const AGAIN = {
  till: Object.entries({ 'products-bootstrap-pos-first-load': 5, 'products-search-pos-page-name-asc-family-metadata-0': 5, 'products-search-pos-text': 5, 'products-search-products-barcode': 5, 'products-filters-pos-scoped': 3 }).flatMap(([id, times]) => Array(times).fill(id)),
  page: ['notifications-summary-bell', 'dashboard-startup-today'],
  report: ['reports-grouped-by-product-365d'],
}
const SALE = 'w-sale-3-lines'

/** What the full-size shop lacks to be signed in to: statements of the seed the row budgets use (read-budget/world.cjs). */
const accountSql = (username, passwordHash) => [
  "INSERT OR IGNORE INTO roles(id, name, code, permissions, is_system) VALUES (901, 'Budget admin', 'admin', '{\"all\":true}', 0)",
  `INSERT INTO users(id, username, name, password, role_id, permissions, is_active, organization_id, must_change_password) VALUES (901, '${username}', 'Budget Admin', '${passwordHash}', 901, '{}', 1, (SELECT id FROM organizations ORDER BY id LIMIT 1), 0) ON CONFLICT(id) DO UPDATE SET password = excluded.password`,
  `INSERT OR REPLACE INTO system_flags(key, value) VALUES ('read_switches', '${JSON.stringify({ epoch: 2, switches: SWITCHES })}')`,
]

const codeText = (json) => (typeof json?.code === 'string' && /^[a-z0-9_]{1,60}$/.test(json.code) ? json.code : 'no code')

/**
 * send(method, url, { body, cookie }) -> { status, json, speed: [trips, read, written, dbMs, ms], cookies };
 * all(sql, ...values) -> rows; label(text) names the slow statements that follow; capped() -> whether the row cap is reached.
 */
async function measurePages({ send, all, origin, ctx, username, password, label = () => {}, capped = () => false, say = console.log, pages = PAGES, sales = 1 }) {
  const shapes = new Map(getShapes(ctx).map((shape) => [shape.id, shape]))
  const missing = Object.values(pages).flat().filter((id) => !shapes.has(id))
  if (missing.length) throw new Error(`no such page request: ${missing.join(', ')}`)

  const start = await send('GET', '/api/organizations/bootstrap')
  const organization = start.json?.organization?.id ?? start.json?.id
  const login = await send('POST', '/api/auth/login', { body: { username, password, organizationId: organization } })
  if (login.status !== 200 || !login.cookies) throw new Error(`the administrator could not sign in: ${login.status} ${codeText(login.json)}`)
  const cookie = login.cookies

  const results = []
  const notMeasured = []
  const line = (kind, id, answers) => {
    const asked = answers.map(({ status, json, speed: [trips, read, written, databaseMs] }) => ({ status, ...(status >= 400 || !status ? { code: codeText(json) } : {}), trips, read, written, databaseMs, ms: Math.round(databaseMs + trips * TRIP_MS) }))
    const good = asked.every((one) => one.status >= 200 && one.status < 300)
    const met = good ? asked.every((one) => one.ms <= LIMITS[kind]) : false
    const one = { kind, id, met, limit: LIMITS[kind], asked }
    results.push(one)
    say(`${met ? 'ok  ' : good ? 'SLOW' : 'FAIL'} ${kind.padEnd(6)} ${id} | ${asked.map((a) => (a.code ? `${a.status} ${a.code} ` : '') + `${a.ms} ms, ${a.trips} trips, ${a.read} read${a.written ? `, ${a.written} written` : ''}`).join(' | ')}`)
  }

  for (const [kind, ids] of Object.entries(pages)) {
    for (const id of ids) {
      if (capped()) { notMeasured.push(id); continue }
      label(id)
      const { url, method } = shapes.get(id)
      const answers = [await send(method, url, { cookie })]
      if (!capped()) answers.push(await send(method, url, { cookie }))
      if (capped()) notMeasured.push(id)
      else line(kind, id, answers)
    }
  }

  // The till's own write, last because it uses up the cap of rows written: the first saved while the quotes are fetched as the till does, the second right after.
  const sale = writeShapes().find((shape) => shape.id === SALE)
  if (sale) {
    label(SALE)
    const answers = []
    // The shapes number their sales from 1 in every process: without a mark of this run the app answers with the sale of the run before.
    const mark = randomBytes(4).toString('hex')
    const world = { orgId: organization, ctx, all, send: async (method, url, body) => {
      const marked = body && JSON.parse(JSON.stringify(body).replaceAll('"rb-', `"rb-${mark}-`))
      if (marked?.offline_owner) marked.offline_owner.authority = origin
      const answer = await send(method, url, { cookie, body: marked })
      // The quotes name the lines by the marked key; the shape compares them with its own.
      if (Array.isArray(answer.json?.pricing_quotes)) for (const quote of answer.json.pricing_quotes) quote.client_line_key = String(quote.client_line_key).replace(`rb-${mark}-`, 'rb-')
      // A 409 names the prices the till has to confirm and writes nothing.
      if (answer.status !== 409 && !capped()) answers.push(answer)
      return { ...answer, text: codeText(answer.json) }
    } }
    try {
      for (let i = 0; i < sales && !capped(); i += 1) await world.send('POST', '/api/sales', await sale.prepare(world))
    } catch (error) {
      if (!capped()) say(`the sales stopped: ${String(error.message).split('\n')[0].slice(0, 120)}`)
    }
    if (answers.length) line('till', SALE, answers)
    if (answers.length < 2 * sales) notMeasured.push(`${SALE} (${answers.length} of ${2 * sales})`)
  }
  label('')
  const over = results.filter((one) => !one.met)
  say(`${results.length} requests, each asked twice: ${results.length - over.length} within their limit, ${over.length} not${over.length ? ` (${over.map((one) => one.id).join(', ')})` : ''}${notMeasured.length ? `; not measured, the row cap: ${notMeasured.join(', ')}` : ''}`)
  return { limits: LIMITS, results, notMeasured, tillMet: results.filter((one) => one.kind === 'till').every((one) => one.met) }
}

async function bundle() {
  const out = await require('esbuild').build({ entryPoints: [path.join(ROOT, 'scripts/speed/entry.ts')], bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], external: ['node:*', 'cloudflare:*'], logLevel: 'error',
    define: { __WORKER_BUILD_REVISION__: '"speed"', __WORKER_BUILD_HASH__: '"speed"', __WORKER_BUILT_AT__: '"2026-11-02T00:00:00Z"' } })
  return out.outputFiles[0].text
}

/** Signs an administrator of its own in, boots the real app in workerd with `transport` as its way to Turso, and measures. `turso` is a D1-shaped binding of the same database. */
async function pagesOf({ turso, ctx, tursoUrl, token, transport, started = () => {}, ...rest }) {
  const username = 'pages_admin'
  const [password, key] = [randomBytes(24).toString('hex'), randomBytes(24).toString('hex')]
  await turso.batch(accountSql(username, require('bcryptjs').hashSync(password, 10)).map((sql) => turso.prepare(sql)))
  const app = new Miniflare({ modules: true, script: await bundle(), compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
    kvNamespaces: ['CACHE'], r2Buckets: ['ASSETS'],
    durableObjects: { SYNC_UPLOADS: { className: 'SyncUploadSession', useSQLite: true }, BROADCAST_HUB: { className: 'BroadcastHub', useSQLite: true } },
    bindings: { PLAN_TIER: 'paid', SPEED_KEY: key, BUSINESS_OS_ORGANIZATION_SLUG: 'budgetorg', BUSINESS_OS_ORGANIZATION_NAME: 'Budget Org', DB_BACKEND: 'libsql', TURSO_DB_URL: tursoUrl, TURSO_AUTH_TOKEN: token },
    log: new Log(LogLevel.ERROR),
    outboundService: async (request) => {
      const answer = await transport(request.url, { method: request.method, headers: Object.fromEntries(request.headers), body: await request.text() })
      return new MiniflareResponse(await answer.text(), { status: answer.status, headers: { 'content-type': 'application/json' } })
    } })
  try {
    const host = 'speed.example.workers.dev'
    const origin = `https://admin.${host}`
    const send = async (method, url, { body, cookie } = {}) => answerOf(await app.dispatchFetch(`https://${host}${url}`, {
      method, headers: { 'x-speed-key': key, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin, ...(cookie ? { cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
    started()
    return await measurePages({ send, origin, ctx, username, password, all: async (sql, ...values) => (await turso.prepare(sql).bind(...values).all()).results, ...rest })
  } finally {
    await app.dispose()
  }
}

module.exports = { pagesOf, measurePages, accountSql, PAGES, AGAIN, LAST, LIMITS, SWITCHES, SALE }
