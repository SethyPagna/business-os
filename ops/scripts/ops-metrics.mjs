#!/usr/bin/env node
// Latency and traffic are production numbers: they go only into the encrypted file, and the public log
// (this repository is public) carries route-group counts, HTTP statuses and PASS/FAIL.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  API_BASE, OpsError, commitId, isMain, publicToken, runId, runMain, say, sleep, summary,
  truncate, writeEncryptedReport,
} from './ops-common.mjs'

export const METRICS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'metrics')
export const QUERY_NAMES = Object.freeze(['route-latency', 'route-errors', 'build-revisions', 'request-shapes', 'background-runs', 'report-atomic-shadow', 'sales-daily-shadow'])
export const MIN_ROWS_FOR_P95 = 100
export const MAX_DAYS = 7
// The shop trades 08:00-20:00 in Cambodia (UTC+7); deploys fall outside. The cron runs every 5 and every 15 minutes
// all day, so its runs fall inside as blob1 'bg' rows: the latency and error queries read 'api' only; the builds list counts every kind and background-runs reports them per label.
export const TRADING_HOURS_UTC = Object.freeze({ start: 1, end: 13 })
const REVISION = /^[A-Za-z0-9._-]{1,64}$/
const ACCOUNT_ID = /^[0-9a-f]{32}$/

// The owner's flows, plus one route no release should move: if it moves, the shift is platform-wide.
export const FLOW_ROUTES = Object.freeze([
  { flow: 'pos-search', method: 'GET', route: '/api/products/search', primary: true },
  { flow: 'pos-search', method: 'GET', route: '/api/products', primary: false },
  { flow: 'pos-search', method: 'GET', route: '/api/inventory/products/search', primary: false },
  { flow: 'pos-search', method: 'GET', route: '/api/products/filters', primary: false },
  { flow: 'checkout', method: 'POST', route: '/api/sales', primary: true },
  { flow: 'checkout', method: 'GET', route: '/api/sales/money-precision-capability', primary: false },
  { flow: 'product-edit', method: 'POST', route: '/api/products', primary: true },
  { flow: 'product-edit', method: 'PUT', route: '/api/products/:id', primary: true },
  { flow: 'product-edit', method: 'POST', route: '/api/inventory/fast-stock-in/commit', primary: false },
  { flow: 'admin-load', method: 'GET', route: '/api/auth/bootstrap', primary: true },
  { flow: 'admin-load', method: 'GET', route: '/api/settings', primary: true },
  { flow: 'admin-load', method: 'GET', route: '/api/notifications/summary', primary: true },
  { flow: 'admin-load', method: 'GET', route: '/api/dashboard/startup', primary: true },
  { flow: 'pos-load', method: 'GET', route: '/api/products/bootstrap', primary: true },
  { flow: 'storefront-load', method: 'GET', route: '/api/portal/config', primary: true },
  { flow: 'storefront-load', method: 'GET', route: '/api/portal/bootstrap', primary: true },
  { flow: 'storefront-load', method: 'GET', route: '/api/portal/catalog/products', primary: true },
  { flow: 'control', method: 'GET', route: '/api/auth/me', primary: true },
])

function isRealDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false
  const date = new Date(`${text}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text
}

const utcStamp = (date) => date.toISOString().slice(0, 19).replace('T', ' ')

export function tradingWindows(from, days) {
  if (!isRealDate(String(from))) throw new OpsError('metrics-bad-from', 'OPS_METRICS_FROM is not a YYYY-MM-DD date.')
  const count = Number(days)
  if (!/^\d+$/.test(String(days)) || count < 1 || count > MAX_DAYS) throw new OpsError('metrics-bad-days', `OPS_METRICS_DAYS must be a whole number from 1 to ${MAX_DAYS}.`)
  const first = Date.parse(`${from}T00:00:00Z`)
  return Array.from({ length: count }, (_, day) => {
    const midnight = first + day * 86_400_000
    return {
      businessDate: new Date(midnight).toISOString().slice(0, 10),
      start: utcStamp(new Date(midnight + TRADING_HOURS_UTC.start * 3_600_000)),
      end: utcStamp(new Date(midnight + TRADING_HOURS_UTC.end * 3_600_000)),
    }
  })
}

// Shadow comparisons decide a switch flip, so they are read over the whole Cambodia business day (17:00 UTC the day before to 17:00 UTC),
// one query per day, so each row carries the business date it belongs to and a day with no comparisons is visible.
export const PER_DAY_QUERIES = Object.freeze(['report-atomic-shadow', 'sales-daily-shadow'])
export const SHADOW_FLIP = Object.freeze({ minDays: 3, maxUnjudgedShare: 0.1 })

export function businessDayWindow(window) {
  const midnight = Date.parse(`${window.businessDate}T00:00:00Z`)
  return { businessDate: window.businessDate, start: utcStamp(new Date(midnight - 7 * 3_600_000)), end: utcStamp(new Date(midnight + 17 * 3_600_000)) }
}

export function summarizeShadow(rows, windows) {
  const total = { comparisons: 0, match: 0, mismatch: 0, error: 0, writeBetween: 0, refused: 0 }
  const compared = new Set()
  for (const row of rows) {
    const n = number(row.comparisons) ?? 0
    const outcome = String(row.outcome)
    total.comparisons += n
    if (n > 0) compared.add(String(row.business_date))
    if (outcome === 'match') total.match += n
    else if (outcome === 'mismatch') total.mismatch += n
    else if (outcome === 'write_between') total.writeBetween += n
    else if (outcome.startsWith('refused')) total.refused += n
    else total.error += n
  }
  const days = windows.length
  const daysCompared = windows.filter((w) => compared.has(w.businessDate)).length
  const unjudged = total.writeBetween + total.refused
  const flipReady = days >= SHADOW_FLIP.minDays && daysCompared === days && total.mismatch === 0 && total.error === 0
    && total.comparisons > 0 && unjudged <= SHADOW_FLIP.maxUnjudgedShare * total.comparisons
  return { ...total, days, daysCompared, flipReady }
}

export function windowClause(windows) {
  return windows.map((w) => `(timestamp >= toDateTime('${w.start}') AND timestamp < toDateTime('${w.end}'))`).join(' OR ')
}

export function revisionClause(revision) {
  if (revision === undefined || revision === '') return ''
  if (!REVISION.test(String(revision))) throw new OpsError('metrics-bad-revision', 'OPS_METRICS_REVISION is not a build revision.')
  return ` AND blob8 = '${revision}'`
}

export function loadTemplate(name, dir = METRICS_DIR) {
  if (!QUERY_NAMES.includes(name)) throw new OpsError('metrics-unknown-query', 'Not a metrics query.')
  return fs.readFileSync(path.join(dir, `${name}.sql`), 'utf8')
}

export function buildQuery(template, { windows, revision }) {
  const body = String(template).split(/\r?\n/).filter((line) => !/^\s*--/.test(line)).join('\n').trim()
  if (body.split('{{WINDOW}}').length !== 2) throw new OpsError('metrics-bad-template', 'A metrics query must hold {{WINDOW}} exactly once.')
  if (body.split('{{REVISION}}').length > 2) throw new OpsError('metrics-bad-template', 'A metrics query holds {{REVISION}} more than once.')
  const sql = body.replace('{{WINDOW}}', () => windowClause(windows)).replace('{{REVISION}}', () => revisionClause(revision))
  if (/\{\{|--|;/.test(sql)) throw new OpsError('metrics-bad-template', 'A metrics query kept a placeholder, a comment or a semicolon.')
  return sql
}

const number = (value) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

const rowsOf = (list) => list.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, /^(route|method|shape|cache|label|status|day|business_date|outcome|first_diff_path)$/.test(key) ? String(value) : number(value)])))

// request-shapes.sql groups by the 13 characters after 'shape=' (the label, then possibly a semicolon and flags): cut at the first semicolon
// and merge the groups of one route/method/label/cache. Sums add; averages are re-weighted by requests; p95 cannot be merged, so the
// largest group p95 is kept (an upper bound, never an understatement).
export function mergeShapeRows(rows) {
  const merged = new Map()
  for (const row of rows) {
    const shape = String(row.shape).split(';')[0]
    const key = [row.route, row.method, shape, row.cache].join('\u0000')
    const into = merged.get(key) || { route: row.route, method: row.method, shape, cache: row.cache, requests: 0, stored_rows: 0, rows_read_total: 0, calls_weight: 0, wall_p95_ms: null }
    into.requests += row.requests || 0
    into.stored_rows += row.stored_rows || 0
    into.rows_read_total += row.rows_read_total || 0
    into.calls_weight += (row.d1_calls_avg || 0) * (row.requests || 0)
    if (row.wall_p95_ms !== null && row.wall_p95_ms !== undefined) into.wall_p95_ms = into.wall_p95_ms === null ? row.wall_p95_ms : Math.max(into.wall_p95_ms, row.wall_p95_ms)
    merged.set(key, into)
  }
  return [...merged.values()].map(({ calls_weight, ...row }) => ({ ...row, rows_read_avg: row.requests ? row.rows_read_total / row.requests : null, d1_calls_avg: row.requests ? calls_weight / row.requests : null }))
}

const normalizeRoute = (route) => (String(route).length > 1 ? String(route).replace(/\/+$/, '') : String(route))

export function flowOf(route, method) {
  const found = FLOW_ROUTES.find((r) => r.route === normalizeRoute(route) && r.method === String(method).toUpperCase())
  return found ? { flow: found.flow, primary: found.primary } : { flow: null, primary: false }
}

// Below MIN_ROWS_FOR_P95 stored rows, fewer than five lie above the 95th percentile: no p95 is reported.
export function summarizeLatency(rows) {
  return rows.map((row) => {
    const storedRows = number(row.stored_rows) ?? 0
    const enough = storedRows >= MIN_ROWS_FOR_P95
    return {
      route: String(row.route),
      method: String(row.method),
      cache: String(row.cache),
      ...flowOf(row.route, row.method),
      requests: number(row.requests),
      storedRows,
      enough,
      wallP50Ms: number(row.wall_p50_ms),
      wallP95Ms: enough ? number(row.wall_p95_ms) : null,
      d1WallP95Ms: enough ? number(row.d1_wall_p95_ms) : null,
      d1CallsAvg: number(row.d1_calls_avg),
      statementsAvg: number(row.statements_avg),
      rowsReadAvg: number(row.rows_read_avg),
    }
  })
}

// The SQL API takes the query as the raw body, not JSON, so ops-common's cfApi does not fit.
export async function queryAnalytics({ fetchImpl = fetch, accountId, token, sql, attempts = 3, timeoutMs = 30000 }) {
  if (!ACCOUNT_ID.test(String(accountId))) throw new OpsError('bad-account-id', 'CLOUDFLARE_ACCOUNT_ID is not a 32-character hex id.')
  let last = { ok: false, status: 0, rows: null, error: 'not run' }
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetchImpl(`${API_BASE}/accounts/${accountId}/analytics_engine/sql`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain', 'user-agent': 'business-os-ops' },
        body: sql,
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await res.text()
      let json = null
      try { json = JSON.parse(text) } catch { /* not JSON */ }
      const rows = json && Array.isArray(json.data) ? json.data : null
      last = { ok: res.ok && rows !== null, status: res.status, rows, error: res.ok && rows !== null ? null : truncate(text, 2000) }
      if (res.status !== 429 && res.status < 500) return last
    } catch (err) {
      last = { ok: false, status: 0, rows: null, error: err && err.name === 'TimeoutError' ? 'timed out' : String(err && err.message) }
    }
    if (attempt < attempts) await sleep(1000 * attempt * attempt)
  }
  return last
}

// D1's own count of rows read and written for each UTC day: Cloudflare's figures, not the app's counter, which misses much.
// Never fails the run: a token without this right leaves the days out and says so.
export const D1_DAYS_BACK = 14
// The hours and the dearest statements of the last days: what reads outside the shop's own requests (backups, checks, timed jobs) shows only here.
export const D1_STATEMENT_DAYS = 6
export async function readD1Days({ fetchImpl = fetch, accountId, token, databaseId, today = new Date(), timeoutMs = 30000 }) {
  const day = (back) => new Date(today.getTime() - back * 86400000).toISOString().slice(0, 10)
  const query = `query D1Days($account: string!, $database: string!, $from: Date!, $to: Date!, $near: Date!) {
  viewer { accounts(filter: { accountTag: $account }) {
    d1AnalyticsAdaptiveGroups(limit: 100, filter: { databaseId: $database, date_geq: $from, date_leq: $to }, orderBy: [date_ASC]) {
      dimensions { date } sum { rowsRead rowsWritten readQueries writeQueries } }
    hours: d1AnalyticsAdaptiveGroups(limit: 400, filter: { databaseId: $database, date_geq: $near, date_leq: $to }, orderBy: [datetimeHour_ASC]) {
      dimensions { datetimeHour } sum { rowsRead rowsWritten } }
    statements: d1QueriesAdaptiveGroups(limit: 120, filter: { databaseId: $database, date_geq: $near, date_leq: $to }, orderBy: [sum_rowsRead_DESC]) {
      count dimensions { query } sum { rowsRead rowsWritten } } } } }`
  try {
    const res = await fetchImpl(`${API_BASE}/graphql`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'business-os-ops' },
      body: JSON.stringify({ query, variables: { account: accountId, database: databaseId, from: day(D1_DAYS_BACK), to: day(0), near: day(D1_STATEMENT_DAYS) } }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    let json = null
    try { json = JSON.parse(await res.text()) } catch { /* not JSON */ }
    const account = json?.data?.viewer?.accounts?.[0]
    const groups = account?.d1AnalyticsAdaptiveGroups
    if (!res.ok || json?.errors?.length || !Array.isArray(groups)) return { ok: false, status: res.status, error: truncate(JSON.stringify(json?.errors ?? null), 500), days: [] }
    return { ok: true, status: res.status, error: null, days: groups.map((group) => ({ date: group.dimensions.date, ...group.sum })), hours: account.hours || [], statements: account.statements || [] }
  } catch (err) {
    return { ok: false, status: 0, error: err && err.name === 'TimeoutError' ? 'timed out' : 'no answer', days: [] }
  }
}

// What Cloudflare's free plan would allow: the computing time of a request (10 ms there) and the size of the database (500 MB there).
// Asked apart from the days above, so that a field Cloudflare does not know leaves only its own part out.
export async function readPlanRoom({ fetchImpl = fetch, accountId, token, databaseId, scriptName, today = new Date(), timeoutMs = 30000 }) {
  const day = (back) => new Date(today.getTime() - back * 86400000).toISOString().slice(0, 10)
  const parts = {
    cpu: `query Cpu($account: string!, $script: string!, $from: Date!, $to: Date!) { viewer { accounts(filter: { accountTag: $account }) {
      rows: workersInvocationsAdaptive(limit: 400, filter: { scriptName: $script, date_geq: $from, date_leq: $to }, orderBy: [date_ASC]) {
        dimensions { date status } sum { requests errors subrequests } quantiles { cpuTimeP50 cpuTimeP75 cpuTimeP90 cpuTimeP95 cpuTimeP99 cpuTimeP999 } } } } }`,
    size: `query Size($account: string!, $database: string!, $from: Date!, $to: Date!) { viewer { accounts(filter: { accountTag: $account }) {
      rows: d1StorageAdaptiveGroups(limit: 100, filter: { databaseId: $database, date_geq: $from, date_leq: $to }, orderBy: [date_ASC]) {
        dimensions { date } max { databaseSizeBytes } } } } }`,
  }
  const all = { account: accountId, script: scriptName, database: databaseId, from: day(D1_STATEMENT_DAYS), to: day(0) }
  const out = {}
  for (const [name, query] of Object.entries(parts)) {
    const variables = Object.fromEntries(Object.entries(all).filter(([key]) => query.includes('$' + key)))
    try {
      const res = await fetchImpl(`${API_BASE}/graphql`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'business-os-ops' },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      let json = null
      try { json = JSON.parse(await res.text()) } catch { /* not JSON */ }
      const rows = json?.data?.viewer?.accounts?.[0]?.rows
      const ok = res.ok && !json?.errors?.length && Array.isArray(rows)
      out[name] = { ok, status: res.status, error: ok ? null : truncate(JSON.stringify(json?.errors ?? null), 500), rows: ok ? rows : [] }
    } catch (err) {
      out[name] = { ok: false, status: 0, error: err && err.name === 'TimeoutError' ? 'timed out' : 'no answer', rows: [] }
    }
  }
  return out
}

/** A path without its ids: the report names pages, never a sale, a customer or a word somebody typed. */
export const pageOf = (trigger) => String(trigger || '').split('?')[0].split('/').map((part) => (/\d|%|@/.test(part) || part.length > 40 ? ':id' : part)).join('/')

// Which pages compute long: the Worker's own request log, summed up at Cloudflare. A token without that right leaves it out.
export async function readCpuByPage({ fetchImpl = fetch, accountId, token, scriptName, now = Date.now(), hours = 24, timeoutMs = 45000 }) {
  const cpu = { key: '$workers.cpuTimeMs', keyType: 'number' }
  const body = {
    queryId: 'ops-cpu-by-page', view: 'calculations', limit: 400, timeframe: { from: now - hours * 3600000, to: now },
    parameters: {
      datasets: ['cloudflare-workers'], filterCombination: 'and',
      filters: [{ key: '$metadata.service', operation: 'eq', type: 'string', value: scriptName }, { key: '$workers.cpuTimeMs', operation: 'exists', type: 'number' }],
      calculations: [{ operator: 'count', alias: 'requests' }, ...['median', 'p75', 'p90', 'p95', 'sum'].map((operator) => ({ operator, alias: operator, ...cpu }))],
      groupBys: [{ type: 'string', value: '$metadata.trigger' }], limit: 400,
    },
  }
  try {
    const res = await fetchImpl(`${API_BASE}/accounts/${accountId}/workers/observability/telemetry/query`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'business-os-ops' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    let json = null
    try { json = JSON.parse(await res.text()) } catch { /* not JSON */ }
    const calculations = json?.result?.calculations
    if (!res.ok || !Array.isArray(calculations)) return { ok: false, status: res.status, error: truncate(JSON.stringify(json?.errors ?? null), 500), pages: [] }
    const pages = new Map()
    for (const calculation of calculations) for (const row of calculation.aggregates || []) {
      const page = pageOf(row.groups?.[0]?.value)
      const at = pages.get(page) || { page, parts: [] }
      at.parts.push([calculation.alias || calculation.calculation, row.value, row.count])
      pages.set(page, at)
    }
    return { ok: true, status: res.status, error: null, pages: [...pages.values()] }
  } catch (err) {
    return { ok: false, status: 0, error: err && err.name === 'TimeoutError' ? 'timed out' : 'no answer', pages: [] }
  }
}

// The most database calls one request of each route made in four weeks: Cloudflare Free lets 50 through to a database outside.
export const CALLS_MAX_SQL = `SELECT blob2 AS route, blob3 AS method, SUM(_sample_interval * double6) AS requests,
  max(double9) AS calls_max, quantileExactWeighted(0.99)(double9, _sample_interval) AS calls_p99, max(double5) AS statements_max
FROM Business_OS_Analytics
WHERE index1 = 'req_metrics' AND blob1 = 'api' AND timestamp > NOW() - INTERVAL '28' DAY
GROUP BY route, method ORDER BY calls_max DESC LIMIT 500`

/** The id of the shop's own database (binding DB) in the Worker's config. */
export function databaseIdOf(toml) {
  const block = toml.split(/^\[\[/m).find((part) => part.startsWith('d1_databases]]') && /^binding\s*=\s*"DB"/m.test(part))
  return /^database_id\s*=\s*"([0-9a-f-]{36})"/m.exec(block || '')?.[1] || null
}

export async function readMetrics({ fetchImpl, accountId, token, from, days, revision, dir = METRICS_DIR }) {
  const windows = tradingWindows(from, days)
  const problems = []
  const queries = {}
  const rows = {}
  for (const name of QUERY_NAMES) {
    const template = loadTemplate(name, dir)
    if (PER_DAY_QUERIES.includes(name)) {
      rows[name] = []
      queries[name] = { status: 200, ok: true, error: null, sql: [] }
      for (const window of windows) {
        const sql = buildQuery(template, { windows: [businessDayWindow(window)], revision })
        const result = await queryAnalytics({ fetchImpl, accountId, token, sql })
        queries[name].sql.push(sql)
        if (!result.ok) Object.assign(queries[name], { status: result.status, ok: false, error: result.error })
        rows[name].push(...(result.rows || []).map((row) => ({ ...row, business_date: window.businessDate })))
      }
      if (!queries[name].ok) problems.push(`metrics-${name}-failed`)
      continue
    }
    const sql = buildQuery(template, { windows, revision })
    const result = await queryAnalytics({ fetchImpl, accountId, token, sql })
    queries[name] = { status: result.status, ok: result.ok, error: result.error, sql }
    rows[name] = result.rows || []
    if (!result.ok) problems.push(`metrics-${name}-failed`)
  }
  const builds = rows['build-revisions']
  if (queries['build-revisions'].ok) {
    if (!builds.length) problems.push('metrics-no-datapoints')
    else if (revision && !builds.some((build) => String(build.revision) === String(revision))) problems.push('metrics-revision-not-served')
  }
  return {
    ok: problems.length === 0,
    problems,
    windows,
    revision: revision || null,
    latency: summarizeLatency(rows['route-latency']),
    errors: rows['route-errors'],
    builds,
    shapes: mergeShapeRows(rowsOf(rows['request-shapes'])),
    background: rowsOf(rows['background-runs']),
    shadow: rowsOf(rows['report-atomic-shadow']),
    shadowSummary: summarizeShadow(rows['report-atomic-shadow'], windows),
    // The stored daily sales totals' own shadow (kind sales_daily_shadow): the same rows, the same flip rule, kept apart so neither flip reads the other's evidence.
    salesDailyShadow: rowsOf(rows['sales-daily-shadow']),
    salesDailyShadowSummary: summarizeShadow(rows['sales-daily-shadow'], windows),
    queries,
  }
}

export function publicLines({ result, bytes, d1Days }) {
  const lines = [['metrics: Analytics Engine request metrics, counts only (the numbers are in the encrypted file)', {}]]
  lines.push(['window: {days} trading days, one build only: {filtered}', { days: result.windows.length, filtered: Boolean(result.revision) }])
  lines.push(['route groups: {groups}', { groups: result.latency.length }])
  lines.push(['request shape groups: {groups}; background labels: {labels}', { groups: result.shapes.length, labels: new Set(result.background.map((row) => row.label)).size }])
  const sh = result.shadowSummary
  if (sh) {
    lines.push(['report atomic shadow: {compared} of {days} business days compared; comparisons {n}, match {match}, mismatch {mismatch}, error {error}, write between {between}, refused {refused}', { compared: sh.daysCompared, days: sh.days, n: sh.comparisons, match: sh.match, mismatch: sh.mismatch, error: sh.error, between: sh.writeBetween, refused: sh.refused }])
    lines.push(['report atomic flip ready: {ready}', { ready: sh.flipReady }])
  }
  const sd = result.salesDailyShadowSummary
  if (sd) {
    lines.push(['sales daily shadow: {compared} of {days} business days compared; comparisons {n}, match {match}, mismatch {mismatch}, error {error}, write between {between}, refused {refused}', { compared: sd.daysCompared, days: sd.days, n: sd.comparisons, match: sd.match, mismatch: sd.mismatch, error: sd.error, between: sd.writeBetween, refused: sd.refused }])
    lines.push(['sales daily flip ready: {ready}', { ready: sd.flipReady }])
  }
  for (const name of QUERY_NAMES) {
    const q = result.queries[name]
    if (q && !q.ok) lines.push(['query {name}: HTTP {status}', { name: publicToken(name), status: q.status }])
  }
  for (const problem of result.problems) lines.push(['problem: {code}', { code: new OpsError(problem) }])
  if (d1Days) lines.push(['database rows a day: read {ok}, {days} days', { ok: d1Days.ok, days: d1Days.days.length }])
  if (bytes !== undefined) lines.push(['encrypted file: {bytes} bytes', { bytes }])
  lines.push(['metrics verdict: {verdict}', { verdict: result.ok ? 'PASS' : 'FAIL' }])
  return lines
}

export async function runMetrics({ env, fetchImpl = fetch }) {
  const get = (name) => {
    const value = env[name]
    if (!value) throw new OpsError('missing-environment', `Environment variable ${name} is not set.`)
    return value
  }
  const outDir = get('OPS_OUT_DIR')
  const startedAt = new Date().toISOString()
  const result = await readMetrics({
    fetchImpl, accountId: get('CLOUDFLARE_ACCOUNT_ID'), token: get('CLOUDFLARE_API_TOKEN'),
    from: get('OPS_METRICS_FROM'), days: env.OPS_METRICS_DAYS || '1', revision: env.OPS_METRICS_REVISION || undefined,
  })
  const commit = commitId()
  const run = runId()
  const payload = { kind: 'metrics', commit, runId: run, startedAt, finishedAt: new Date().toISOString(), minRowsForP95: MIN_ROWS_FOR_P95, ...result }
  const toml = fs.readFileSync(path.join(METRICS_DIR, '../../../cloudflare/wrangler.toml'), 'utf8')
  const databaseId = databaseIdOf(toml)
  payload.d1Days = databaseId ? await readD1Days({ fetchImpl, accountId: get('CLOUDFLARE_ACCOUNT_ID'), token: get('CLOUDFLARE_API_TOKEN'), databaseId }) : { ok: false, status: 0, error: 'no database in the config', days: [] }
  const cloudflare = { fetchImpl, accountId: get('CLOUDFLARE_ACCOUNT_ID'), token: get('CLOUDFLARE_API_TOKEN'), scriptName: /^name\s*=\s*"([^"]+)"/m.exec(toml)?.[1] || '' }
  if (databaseId) payload.planRoom = await readPlanRoom({ ...cloudflare, databaseId })
  payload.cpuByPage = await readCpuByPage(cloudflare)
  payload.callsMax = await queryAnalytics({ fetchImpl, accountId: cloudflare.accountId, token: cloudflare.token, sql: CALLS_MAX_SQL })
  const report = writeEncryptedReport(outDir, `metrics-${run}`, payload, { kind: 'metrics', name: 'request-metrics', commit, runId: run, createdAt: payload.finishedAt })
  return { result, report, lines: publicLines({ result, bytes: report.bytes, d1Days: payload.d1Days }) }
}

async function main() {
  const { result, lines } = await runMetrics({ env: process.env })
  for (const [template, values] of lines) {
    say(template, values)
    summary(template, values)
  }
  return result.ok ? 0 : 1
}

if (isMain(import.meta.url)) runMain(main)
