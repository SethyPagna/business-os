'use strict'
// Shared by the read-budget native tests and by measure.cjs: budgets, the checks, and the GET / ANALYZE / write passes.
const fs = require('node:fs')
const path = require('node:path')
const { bootWorld, runShape, lastStatements, explain } = require('./world.cjs')
const { getShapes, worldGroups } = require('./shapes.cjs')
const { writeShapes, measureWrite, waitingCount } = require('./writes.cjs')

const { BUDGETS_FILE, FREE_CALL_LIMIT, loadBudgets, today, roundUp, callsLimit, passOf, liveProblems } = require('./budgets.cjs')

// READ_BUDGET_ONLY=<regex> narrows a local run to the shape ids it matches (diagnosis only; the gate runs them all).
const only = (id) => !process.env.READ_BUDGET_ONLY || new RegExp(process.env.READ_BUDGET_ONLY).test(id)

// The GET shapes are measured with the read switches budgets.json passes.free lists stored (lib/readSwitches.ts reads them from system_flags), because that is the
// state the Free plan is meant to run in; the write shapes are measured with none. READ_BUDGET_SWITCHES=off measures the GET shapes with none (the old
// paths), for a before/after comparison. One state for the whole pass: flipping it between shapes would restart the isolate and move the rows of the
// shapes that follow (a cold isolate reads more, a second login adds a session row every request reads).
const getSwitches = (budgets) => (process.env.READ_BUDGET_SWITCHES === 'off' ? undefined : passOf(budgets, 'free').switches)

// A shape's file is fixed by its id, so adding a shape never moves another one.
const PARTS = 3
const part = (id) => [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % PARTS

// The waiting count's id sorts after the open count's, the order the pinned rows of the waiting-count shapes were measured in.
const CHECK_ID_START = '00000000'
const WAITING_ID_START = 'ffffffff'

async function ensureCheckId(world) {
  if (world.state?.checkId) return world.state.checkId
  const ids = (await world.all('SELECT id FROM products WHERE is_active=1 ORDER BY id LIMIT 20')).map((r) => r.id)
  world.uuidStart = CHECK_ID_START
  let r
  try { r = await world.send('POST', '/api/inventory-checks/sessions', { branchId: 1, title: 'Budget count', productIds: ids, scope: {}, requestId: 'budget-check-1' }) } finally { world.uuidStart = undefined }
  world.state = { ...world.state, checkId: r.json?.item?.id || 'none' }
  return world.state.checkId
}

// A count a counter submitted that waits for approval (the shapes that read what an approver reads: its detail, its units, the list's waiting filter).
async function ensureWaitingId(world) {
  if (world.state?.waitingId) return world.state.waitingId
  let made
  world.uuidStart = WAITING_ID_START
  try { made = await waitingCount(world, { offset: 1350, counting: true, fixStock: false }) } finally { world.uuidStart = undefined; await world.restoreSwitches() }
  world.state = { ...world.state, waitingId: made.id }
  return made.id
}

async function ensureStockKey(world) {
  if (world.state?.stockKey) return world.state.stockKey
  const r = await world.send('GET', '/api/products/stock-in-sessions?page=1&pageSize=5')
  const first = r.json && (r.json.items || r.json.sessions || [])[0]
  world.state = { ...world.state, stockKey: (first && (first.key || first.session_key || first.id)) || 'none' }
  return world.state.stockKey
}

// A mid-export cursor for the Expenses export shapes (routes/feesCatalog.ts, lib/expenseReads.ts encodeFeeCursor: base64url of {v, e, s, h}): resume after the
// 2,000th expense of the list and the middle courier sale of the sale list, with the highest ids as the export started. Read from the seeded database directly.
async function ensureFeeCursor(world) {
  if (world.state?.feeCursor) return world.state.feeCursor
  const courier = 'delivery_actual_cost_usd IS NOT NULL OR delivery_actual_cost_khr IS NOT NULL'
  const [e] = await world.all('SELECT fee_date, id FROM fees ORDER BY fee_date DESC, id DESC LIMIT 1 OFFSET 1999')
  const [{ n }] = await world.all(`SELECT COUNT(*) AS n FROM sales WHERE ${courier}`)
  const [s] = await world.all(`SELECT date(created_at, '+7 hours') AS d, datetime(created_at) AS dt, id FROM sales WHERE ${courier} ORDER BY d DESC, dt DESC, id DESC LIMIT 1 OFFSET ?`, Math.floor(n / 2))
  const [h] = await world.all('SELECT (SELECT MAX(id) FROM fees) AS f, (SELECT MAX(id) FROM sales) AS s')
  const token = Buffer.from(JSON.stringify({ v: 1, e: [e.fee_date, e.id], s: [s.d, s.dt, s.id], h: [h.f, h.s] })).toString('base64url')
  world.state = { ...world.state, feeCursor: token }
  return token
}

// The cursor of the row just before page 400 of 25 of the all-time Stock Changes list (INV-B S8: lib/stockLedgerQuery.ts encodeStockLedgerCursor, version 1): its instant
// as the ORDER BY computes it, its UTC date and its id. test-stock-ledger-keyset-native.cjs proves this cursor lands on the offset list's page 200.
async function ensureLedgerCursor(world) {
  if (world.state?.ledgerCursor) return world.state.ledgerCursor
  const [row] = await world.all("SELECT id, substr(created_at, 1, 10) AS d, COALESCE(strftime('%Y-%m-%d %H:%M:%f', created_at), created_at) AS i FROM inventory_movements ORDER BY COALESCE(strftime('%Y-%m-%d %H:%M:%f', created_at), created_at) DESC, id DESC LIMIT 1 OFFSET 9974")
  const token = Buffer.from(JSON.stringify({ v: 1, d: row.d, i: row.i, id: row.id })).toString('base64url')
  world.state = { ...world.state, ledgerCursor: token }
  return token
}

// The ids the GET shapes name exist before anything is measured, so the order of shapes never changes the data.
async function prepareWorld(world, { salesDays = false } = {}) {
  await ensureCheckId(world)
  await ensureStockKey(world)
  if (salesDays) await fillSalesDays(world)
}

// Opt-in: only a shape marked `salesDays: true` is measured in a world where this ran, and such a shape never shares a world with another (worldGroups), so no other shape's
// rows, statements or plans can move. The real recompute (world.cjs /__budget/sales-daily-fill) stores every past day, with the switch sales_daily on for the step alone.
async function fillSalesDays(world) {
  await world.addSwitches(['sales_daily'])
  await world.restart()
  const r = await world.send('POST', '/__budget/sales-daily-fill', undefined, { deadlineMs: 900000 })
  await world.restoreSwitches()
  await world.restart()
  if (r.status !== 200 || r.json?.result?.more || r.json?.result?.skipped) throw new Error('sales days fill: ' + r.status + ' ' + String(r.text).slice(0, 300))
  const [dirty] = await world.all("SELECT COUNT(*) AS n FROM sales_daily_totals WHERE business_date <> '' AND state <> 0 AND business_date < ?", world.ctx.today)
  if (dirty.n) throw new Error(`sales days fill: ${dirty.n} past days are still dirty after ${r.json.rounds} rounds`)
  const [stored] = await world.all('SELECT COUNT(*) AS n FROM sales_day_money')
  if (!stored.n) throw new Error('sales days fill: no stored day rows')
  world.salesDaysRounds = r.json.rounds
}

// Placeholders are resolved before the isolate restarts, so the measured request is the first on a fresh isolate.
async function resolveUrl(world, url) {
  let out = url
  if (out.includes('{{checkId}}')) out = out.replaceAll('{{checkId}}', await ensureCheckId(world))
  if (out.includes('{{waitingId}}')) out = out.replaceAll('{{waitingId}}', await ensureWaitingId(world))
  if (out.includes('{{stockKey}}')) out = out.replaceAll('{{stockKey}}', encodeURIComponent(await ensureStockKey(world)))
  if (out.includes('{{feeCursor}}')) out = out.replaceAll('{{feeCursor}}', await ensureFeeCursor(world))
  if (out.includes('{{ledgerCursor}}')) out = out.replaceAll('{{ledgerCursor}}', await ensureLedgerCursor(world))
  return out
}

// A shape that names read switches has them added to the pass's own around its one measured request, and the pass's switches put back afterwards, so no
// other shape ever runs with one more on (or with the pass's own switches gone: read-budget/switches.cjs).
const setSwitches = (world, names) => world.addSwitches(names)
const clearSwitches = (world) => world.restoreSwitches()
const withSwitches = (names, url, without = []) => ({ prepare: (world) => world.addSwitches(names, { without }), run: async (world, send) => { try { return await send('GET', url) } finally { await clearSwitches(world) } } })

// A shape with `role: 'pictures-only'` is measured signed in as a person who may only see pictures and names. The role, the person, the device and the session are made
// before the request (and its cold restart) and taken away after it, with whatever the sign-in wrote, so no other shape's rows, statements or fingerprints see them.
const PICTURES_ONLY = JSON.stringify({ products_image_only: true, products_image_only_show_brand: true, products_image_only_show_category: true })
const SIGN_IN_TABLES = ['audit_logs', 'user_sessions', 'rate_limit_events', 'login_lockouts']
const picturesOnly = (url, switches) => ({
  prepare: async (world) => {
    if (switches.length) await setSwitches(world, switches)
    const before = {}
    for (const table of SIGN_IN_TABLES) before[table] = (await world.all(`SELECT COALESCE(MAX(rowid), 0) AS top FROM ${table}`))[0].top
    const hash = require('bcryptjs').hashSync('budget-password-3', 4)
    await world.db.prepare("INSERT INTO roles(id,name,code,permissions,is_system) VALUES(903,'Pictures only','employee',?,0)").bind(PICTURES_ONLY).run()
    await world.db.prepare("INSERT INTO users(id,username,name,password,role_id,permissions,is_active,organization_id,must_change_password) VALUES(903,'budget_pictures','budget_pictures',?,903,'{}',1,?,0)").bind(hash, world.orgId).run()
    await world.db.prepare("INSERT INTO trusted_devices(user_id, device_id, device_name, status, decided_at) VALUES(903,'budget-pictures','budget pictures','approved',datetime('now'))").run()
    const login = await world.send('POST', '/api/auth/login', { username: 'budget_pictures', password: 'budget-password-3', organizationId: world.orgId, deviceId: 'budget-pictures' }, { cookie: null })
    if (!login.setCookie) throw new Error('pictures-only fixture: could not sign in: ' + login.text.slice(0, 200))
    return { cookie: login.setCookie.split(';')[0], before }
  },
  run: async (world, send, { cookie, before }) => {
    try { return await world.send('GET', url, undefined, { cookie, miss: true }) } finally {
      if (switches.length) await clearSwitches(world)
      for (const table of SIGN_IN_TABLES) await world.db.prepare(`DELETE FROM ${table} WHERE rowid > ?`).bind(before[table]).run()
      for (const [table, column] of [['trusted_devices', 'user_id'], ['users', 'id'], ['roles', 'id']]) await world.db.prepare(`DELETE FROM ${table} WHERE ${column} = 903`).run()
    }
  },
})

async function measureGet(world, shape, { cold = true, statements = false, fingerprints = false } = {}) {
  if (shape.needsWaiting && !world.state?.waitingId) {
    // The fixture signs a counter in and swaps the stored switches around its own requests: a fresh isolate and the admin session again, so the measured request meets the pass's switches.
    await ensureWaitingId(world)
    await world.restart(); await world.login()
  }
  const url = await resolveUrl(world, shape.url)
  const probe = { method: 'GET', url, anon: shape.anon, ...(shape.role ? picturesOnly(url, shape.switches || []) : shape.switches || shape.without ? withSwitches(shape.switches || [], url, shape.without || []) : {}) }
  const out = { url }
  if (shape.dirtyDays) await dirtyPastDays(world, shape.dirtyDays)
  try {
    if (cold) out.cold = await runShape(world, probe, { cold: true })
    out.warm = await runShape(world, probe, { cold: false, fingerprints })
    if (statements) out.statements = await lastStatements(world)
  } finally { if (shape.dirtyDays) await fillSalesDays(world) }
  return out
}

// The n latest past days with a stored row go dirty (as an edit of one of their sales does); the real recompute stores them again afterwards.
async function dirtyPastDays(world, n) {
  const days = (await world.all("SELECT business_date AS d FROM sales_daily_totals WHERE business_date <> '' AND business_date < ? ORDER BY business_date DESC LIMIT ?", world.ctx.today, n)).map((r) => r.d)
  if (days.length !== n) throw new Error(`sales days: ${days.length} stored past days, ${n} wanted`)
  await world.db.prepare(`UPDATE sales_daily_totals SET state = 1 WHERE business_date IN (${days.map(() => '?').join(',')})`).bind(...days).run()
}

const codeOf = (r) => r.code || (r.status >= 400 ? 'http_' + r.status : undefined)

// problems of one measured GET against its entry; [] when within budget
function getProblems(entry, m, { analyze = false, on = today() } = {}) {
  const out = []
  const warm = m.warm
  if (warm.overDeadline) return [`over budget: no answer within the deadline`]
  if (warm.status !== entry.status) out.push(`status ${warm.status}, budget has ${entry.status}`)
  else if (entry.expect_rows) {
    const held = entry.expect_rows.path.split('.').reduce((node, key) => (node == null ? node : node[key]), warm.json)
    const n = Array.isArray(held) ? held.length : -1
    if (n < entry.expect_rows.min) out.push(`the answer holds ${n < 0 ? 'no list' : n + ' rows'} at "${entry.expect_rows.path}", the budget needs at least ${entry.expect_rows.min}: the shape no longer reads the data its ceiling was measured on`)
  }
  if (m.cold) {
    if (m.cold.overDeadline) out.push('cold request: no answer within the deadline')
    else if (m.cold.calls > callsLimit(entry, on)) out.push(`cold calls ${m.cold.calls} > ${callsLimit(entry, on)}`)
  }
  const rowsMax = analyze ? entry.rows_max_analyze : entry.rows_max
  if (warm.rowsRead > rowsMax) out.push(`rows read ${warm.rowsRead} > ${rowsMax}${analyze ? ' (with ANALYZE)' : ''}`)
  if (!analyze && warm.rowsWritten > entry.rows_written_max) out.push(`rows written ${warm.rowsWritten} > ${entry.rows_written_max}`)
  return out
}

// A pinned statement must show its index in EXPLAIN QUERY PLAN.
async function pinProblems(world, entry, statements) {
  const out = []
  for (const pin of entry.pins || []) {
    const stmt = statements.find((s) => s.sql.includes(pin.match))
    if (!stmt) { out.push(`pinned statement not executed: ${pin.match}`); continue }
    const plan = await explain(world, stmt)
    if (!plan || !plan.some((line) => line.includes(pin.index))) out.push(`plan of "${pin.match}" no longer uses ${pin.index}: ${(plan || []).join(' | ').slice(0, 200)}`)
  }
  return out
}

// The Worker keeps the read switches it last read for READ_SWITCH_MEMO_MS (15 s) per isolate, and the ANALYZE pass measures every shape warm on ONE isolate. A shape that names switches
// (the ic_simple ones: the switch row is set around their request only) would otherwise run on the switch state of the shape before it: right after a switch-OFF shape it was measured on
// the OFF path (218M rows read under ANALYZE instead of ~0.3M) and a green run proved nothing about the ON path. So whenever the switch state a shape needs differs from the one the
// isolate last read, a fresh isolate is started first; consecutive shapes with the same switches share an isolate as before. The session cookie survives the restart, so the fence
// does not log in again: every login adds a session row, and a pass with more switch changes read more rows on every later shape (customers-phone-search, files).
function switchFence() {
  let read = ''
  return async (world, shape) => {
    const wanted = (shape.switches || []).join(',') + (shape.without ? '-' + shape.without.join(',') : '')
    if (wanted === read) return
    await world.restart()
    read = wanted
  }
}

// `analyzeDb: false` runs the warm-only (analyze) measurement without the ANALYZE statistics: the switch memo test needs the shapes to be fast. `observe(shape, measurement)` sees every measured shape.
async function runGetPass(opts) {
  const budgets = loadBudgets()
  const byId = new Map(budgets.shapes.map((e) => [e.id, e]))
  const reds = []
  let n = 0
  for (const salesDays of worldGroups((s) => (opts.partIndex === undefined || part(s.id) === opts.partIndex) && only(s.id))) n += await runGetGroup(opts, budgets, byId, reds, salesDays)
  console.log(`${opts.label}: ${n} shapes measured, ${reds.length} over budget`)
  for (const line of reds) console.error('RED ' + line)
  if (reds.length) process.exitCode = 1
  return reds
}

async function runGetGroup({ partIndex, analyze = false, analyzeDb = analyze, observe }, budgets, byId, reds, salesDays) {
  const world = await bootWorld({ tier: passOf(budgets, 'free').tier, switches: getSwitches(budgets) })
  const fence = switchFence()
  let n = 0
  try {
    await prepareWorld(world, { salesDays })
    if (analyzeDb) await world.analyze()
    if (analyze) { await world.restart(); await world.login() }
    const shapes = getShapes(world.ctx).filter((s) => (partIndex === undefined || part(s.id) === partIndex) && only(s.id) && Boolean(s.salesDays) === salesDays)
    for (const shape of shapes) {
      const entry = byId.get(shape.id)
      if (!entry) { reds.push(`${shape.id}: no budget in budgets.json`); continue }
      let m
      try {
        if (analyze) await fence(world, shape)
        // Every shape, ANALYZE pass included, is measured warm after one cold request in the same isolate: a single first request lands on
        // whatever time-boxed cache an earlier shape happened to leave (Dashboard stock overview, import jobs), and the pass reddened at random.
        m = await measureGet(world, shape, { cold: true, statements: Boolean(entry.pins) })
      } catch (e) { reds.push(`${shape.id}: threw ${String(e.message).slice(0, 160)}`); continue }
      if (observe) observe(shape, m)
      const problems = [...getProblems(entry, m, { analyze }), ...(m.warm.overDeadline || !entry.pins ? [] : await pinProblems(world, entry, m.statements))]
      n += 1
      if (problems.length) reds.push(`${shape.id} (${entry.route}): ${problems.join('; ')}`)
    }
  } finally { await world.dispose() }
  return n
}

// The live pass: every GET shape once, cold, in the state production runs in (budgets.json passes.live: tier, stored switches). It enforces the calls of one request
// (the live ceiling and the Free hard limit; a known failure may not get worse and must go once fixed) and the HTTP status the entry records. Rows are not budgeted here: the free pass owns them. A
// failure of the pass names its shape, its route and the call count measured, so the entry to add or remove is in the message.
async function runLivePass({ partIndex, label, observe }) {
  const budgets = loadBudgets()
  const pass = passOf(budgets, 'live')
  const byId = new Map(budgets.shapes.map((e) => [e.id, e]))
  const world = await bootWorld({ tier: pass.tier, seedTier: pass.seedTier, switches: pass.switches })
  const reds = []
  let n = 0
  try {
    await prepareWorld(world)
    // The stored-sales-day shapes need their own filled world and carry their calls in the Free pass (cold calls, with today + 2 live days); this pass keeps the plain world.
    const shapes = getShapes(world.ctx).filter((s) => (partIndex === undefined || part(s.id) === partIndex) && only(s.id) && !s.salesDays)
    for (const shape of shapes) {
      const entry = byId.get(shape.id)
      if (!entry) { reds.push(`${shape.id}: no budget in budgets.json`); continue }
      let m
      try {
        const url = await resolveUrl(world, shape.url)
        const probe = { method: 'GET', url, anon: shape.anon, ...(shape.role ? picturesOnly(url, shape.switches || []) : shape.switches || shape.without ? withSwitches(shape.switches || [], url, shape.without || []) : {}) }
        m = await runShape(world, probe, { cold: true })
      } catch (e) { reds.push(`${shape.id}: threw ${String(e.message).slice(0, 160)}`); continue }
      if (observe) observe(shape, m)
      n += 1
      const problems = m.overDeadline ? ['live pass: no answer within the deadline'] : liveProblems(pass, shape.id, m.calls, m.status, entry.status)
      if (problems.length) reds.push(`${shape.id} (${entry.route}): ${problems.join('; ')}`)
    }
  } finally { await world.dispose() }
  console.log(`${label}: ${n} shapes measured in the live state (${pass.tier}, switches ${JSON.stringify(pass.switches)}), ${reds.length} over`)
  for (const line of reds) console.error('RED ' + line)
  if (reds.length) process.exitCode = 1
  return reds
}

// A write shape: the same ceilings, plus a refused shape must refuse before it writes anything.
function writeProblems(entry, m) {
  if (m.overDeadline) return ['over budget: no answer within the deadline']
  const out = []
  if (m.status !== entry.status) out.push(`status ${m.status} ${m.code || ''}, budget has ${entry.status}`)
  if (entry.expect && entry.expect.refused) {
    if (codeOf(m) !== entry.expect.refused) out.push(`refusal code ${codeOf(m)}, budget has ${entry.expect.refused}`)
    if (m.changed.length) out.push(`a refused request wrote: ${m.changed.join(', ')}`)
  }
  if (m.calls > callsLimit(entry)) out.push(`cold calls ${m.calls} > ${callsLimit(entry)}`)
  if (m.rowsRead > entry.rows_max) out.push(`rows read ${m.rowsRead} > ${entry.rows_max}`)
  if (m.rowsWritten > entry.rows_written_max) out.push(`rows written ${m.rowsWritten} > ${entry.rows_written_max}`)
  return out
}

// The write shapes are budgeted on the Free config as it runs once call_counting is ON (P1.1): admission counts D1 calls, a db.batch() is one.
// OFF, the same shapes are refused or deferred by the statement count; test-call-counting-free-native.cjs proves both sides.
async function runWritePass({ label, switches = { call_counting: 'on' } }) {
  const byId = new Map(loadBudgets().shapes.map((e) => [e.id, e]))
  const world = await bootWorld({ tier: 'free', switches })
  const reds = []
  let n = 0
  try {
    for (const shape of writeShapes(world.ctx).filter((s) => s.variant === 'base' && only(s.id))) {
      const entry = byId.get(shape.id)
      if (!entry) { reds.push(`${shape.id}: no budget in budgets.json`); continue }
      let m
      try { m = await measureWrite(world, shape) } catch (e) { reds.push(`${shape.id}: threw ${String(e.message).slice(0, 200)}`); continue }
      const problems = writeProblems(entry, m)
      n += 1
      if (problems.length) reds.push(`${shape.id} (${entry.route}): ${problems.join('; ')}`)
    }
  } finally { await world.dispose() }
  console.log(`${label}: ${n} write shapes measured, ${reds.length} over budget`)
  for (const line of reds) console.error('RED ' + line)
  if (reds.length) process.exitCode = 1
  return reds
}

module.exports = { runLivePass, getSwitches, ensureFeeCursor, prepareWorld, writeProblems, runWritePass, loadBudgets, today, roundUp, callsLimit, part, measureGet, getProblems, pinProblems, runGetPass, ensureCheckId, resolveUrl, codeOf, BUDGETS_FILE, FREE_CALL_LIMIT, setSwitches, clearSwitches, switchFence }
