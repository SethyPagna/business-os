'use strict'
// The daily allowance governor's admission half (lib/readBudgetAdmission.ts, lib/readBudgetRoutes.ts) on the real Worker in workerd with its real D1.
// The isolate's zone memory is not reachable from outside, so each case seeds quota_usage for today's UTC day BEFORE a fresh isolate starts, sets the read
// switch `governor`, and waits until X-BOS-Budget shows the seeded zone (the first request learns the mode, the next schedules the one refresh read). Then one
// representative request per class is sent (the pure test pins the class of every registered template). What it pins, for the read allowance and again for
// the write allowance, seeded at 69.9 / 70 / 84.9 / 85 / 94.9 / 95 per cent (the edge levels sit 0.05 per cent inside their band, so a few warm-up rows
// cannot move them; the exact edge is pinned by the pure zone test):
//  * shadow: nothing is refused, X-BOS-Budget names the stage and the would-be decision, on authenticated /api responses only;
//  * on: red refuses H with 429 read_budget_shed, black refuses H and N with 429 read_budget_reserved, P is served at every stage;
//  * a 429 makes no D1 call after the session lookup;
//  * observe is invisible: the same requests with the switch off and in shadow on a day seeded at 96 per cent answer the same status and body, make the same
//    D1 calls and read the same rows, whatever the class; a sale and a stock receiving do the same in shadow and in on at 96 per cent as with the switch off;
//  * like with like: two worlds started from the same seed, one with a day seeded at 10 per cent and one at 96 per cent, run the same sequence of a stock
//    receiving and a sale; the k-th request of one is compared with the k-th of the other (status, rows written, rows read, calls, statements);
//  * Paid never refuses, however full the day looks; switch off sends no header and refuses nothing.
// Mutants (GOVERNOR_MUTANT=<name>, each must be RED): shadow_refuses, sale_refused, receiving_refused, alert_never (matrix-shadow), paid_refuses.
// Run (from cloudflare/): RUNNER_TEMP=<scratch> node scripts/test-read-budget-admission-native.cjs
const { bootWorld, ORIGIN } = require('./read-budget/world.cjs')
const { writeShapes } = require('./read-budget/writes.cjs')

const MUTANTS = {
  shadow_refuses: [{ name: 'shadow-refuses', file: 'src/lib/readBudgetAdmission.ts', from: "mode === 'on' && plan.governorEnforces", to: 'plan.governorEnforces' }],
  sale_refused: [{ name: 'sale-refused', file: 'src/lib/readBudgetRoutes.ts', from: "...group('sales', ['POST', 'GET /:id/amendments'", to: "...group('sales', ['GET /:id/amendments'" }],
  receiving_refused: [{ name: 'receiving-refused', file: 'src/lib/readBudgetRoutes.ts', from: "'POST /sessions', 'POST /fast-stock-in/commit', ", to: "'POST /sessions', " }],
  alert_never: [{ name: 'alert-never', file: 'src/lib/readBudgetAdmission.ts', from: 'if (!plan.governorEnforces || !governorAlerter.due(reading) ||', to: 'if (true || !plan.governorEnforces || !governorAlerter.due(reading) ||' }],
  paid_refuses: [{ name: 'paid-refuses', file: 'src/lib/planTier.ts', from: 'governorEnforces: false,', to: 'governorEnforces: true,' }],
}
// GOVERNOR_PHASES=matrix-shadow,matrix-on,observe,writes,paid (default all): one phase per lock hold keeps each run under the helper's 580 s.
const PHASES = new Set((process.env.GOVERNOR_PHASES || 'matrix-shadow,matrix-on,observe,writes,paid').split(','))
const READ_LIMIT = 5_000_000
const WRITE_LIMIT = 100_000
const RESOURCES = ['d1_rows_read', 'd1_rows_written']
const LEVELS = [['69.9', 69.9, 'green'], ['70', 70.05, 'amber'], ['84.9', 84.9, 'amber'], ['85', 85.05, 'red'], ['94.9', 94.9, 'red'], ['95', 95.05, 'black']]
const PROBES = [
  ['P', '/api/branches'], ['P', '/api/settings'], ['P', '/api/users'], ['P', '/api/sales?startDate=2026-12-01&endDate=2026-12-01'], ['N', '/api/promotions'], ['N', '/api/transfers'], ['N', '/api/inventory-checks/products?sortBy=name'],
  ['H', '/api/reports/overview'], ['H', '/api/sales'], ['H', '/api/inventory-checks/products?sortBy=stock'],
]
const refusedBy = { green: () => null, amber: () => null, red: (c) => (c === 'H' ? 'read_budget_shed' : null), black: (c) => (c === 'P' ? null : 'read_budget_reserved') }

const reds = []
const check = (ok, message) => { if (!ok) reds.push(message) }
// The governor's day is the UTC date of the Worker's clock; world.ctx.anchorDate is the Cambodia date (UTC+7), a different day for seven hours of every UTC day. D1's own clock
// is the one the Worker shares, so the quota day is asked of it instead of building a calendar date from the Node clock.
const today = async (world) => String((await world.db.prepare("SELECT date('now') AS d").first()).d)
const governorFree = (stmts) => stmts.filter((s) => !/quota_usage/.test(s))

async function call(world, method, url, { body, anon } = {}) {
  const headers = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: ORIGIN, 'x-budget-miss': '1', ...(!anon && world.cookie ? { cookie: world.cookie } : {}) }
  const response = await world.mf.dispatchFetch(ORIGIN + url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* not JSON */ }
  const h = (name) => response.headers.get(name)
  const budget = h('x-bos-budget')
  const parts = Object.fromEntries(String(budget || '').split(';').filter(Boolean).map((p) => p.split('=')))
  const stmts = ((await world.last()).stmts || []).map((s) => String(s.raw))
  return { status: response.status, json, text, budget, zone: parts.zone, would: parts.would, retryAfter: h('retry-after'), calls: Number(h('x-d1-calls')), rr: Number(h('x-d1-rr')), rw: Number(h('x-d1-rw')), stmts }
}

async function seed(world, readUsed, writtenUsed) {
  await world.db.prepare('DELETE FROM quota_usage WHERE resource IN (?, ?)').bind(...RESOURCES).run()
  const insert = world.db.prepare('INSERT INTO quota_usage (resource, window_key, used, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)')
  const day = await today(world)
  await world.db.batch([insert.bind(RESOURCES[0], day, Math.round(readUsed)), insert.bind(RESOURCES[1], day, Math.round(writtenUsed))])
}

// A fresh isolate that has learned the mode and the seeded zone; returns false when the zone never showed.
async function startIsolate(world, mode, expectedZone) {
  await world.setSwitches({ governor: mode === 'on' ? 'on' : 'shadow:0.05' })
  await world.restart()
  await call(world, 'GET', '/api/auth/bootstrap')
  for (let i = 0; i < 8; i += 1) {
    const r = await call(world, 'GET', '/api/settings')
    if (r.zone === expectedZone) return true
  }
  return false
}

// The Telegram alert's claim (lib/readBudgetAlert.ts): an isolate that has seen amber, red or black has claimed that zone for today in waitUntil, exactly once
// however many isolates saw it; green claims nothing. The send itself is not reached here: the fixture has no Telegram settings, and no chat is ever called.
async function checkAlertClaim(world, tag, zone) {
  const count = async () => Number((await world.db.prepare('SELECT COUNT(*) AS n FROM quota_usage WHERE resource = ? AND window_key = ?').bind(`governor_alert_${zone}`, await today(world)).first()).n)
  // No timers: each further request is the sync point (the previous request's waitUntil work has been given every chance to finish by the next answer). Green and
  // non-green alike get the same number of requests, so a claim that arrives late in green is caught the same way a late one in amber is awaited.
  let claimed = await count()
  for (let i = 0; i < 4; i += 1) {
    if (zone !== 'green' && claimed >= 1) break
    await call(world, 'GET', '/api/settings')
    claimed = await count()
  }
  check(claimed === (zone === 'green' ? 0 : 1), `${tag}: ${claimed} alert claims for zone ${zone} today`)
}

async function matrix(world, mode, axis, [label, percent, zone]) {
  const tag = `${mode} ${axis} ${label}%`
  await seed(world, axis === 'read' ? (READ_LIMIT * percent) / 100 : 0, axis === 'written' ? (WRITE_LIMIT * percent) / 100 : 0)
  if (!(await startIsolate(world, mode, zone))) { check(false, `${tag}: the isolate never showed zone ${zone}`); return }
  await checkAlertClaim(world, tag, zone)
  for (const [cls, url] of PROBES) {
    // A heavy report reads enough rows to move the day itself: each starts from its own seed and a fresh isolate.
    if (cls === 'H') {
      await seed(world, axis === 'read' ? (READ_LIMIT * percent) / 100 : 0, axis === 'written' ? (WRITE_LIMIT * percent) / 100 : 0)
      if (!(await startIsolate(world, mode, zone))) { check(false, `${tag} ${url}: the isolate never showed zone ${zone}`); continue }
    }
    const r = await call(world, 'GET', url)
    const would = refusedBy[zone](cls)
    check(r.zone === zone, `${tag} ${cls} ${url}: header zone ${r.zone}, expected ${zone}`)
    check((r.would || 'serve') === (would || 'serve'), `${tag} ${cls} ${url}: would=${r.would}, expected ${would || 'serve'}`)
    if (mode === 'shadow') {
      check(r.status !== 429, `${tag} ${cls} ${url}: refused in shadow`)
      continue
    }
    if (would) {
      check(r.status === 429, `${tag} ${cls} ${url}: status ${r.status}, expected 429`)
      check(r.json && r.json.code === would && r.json.success === false && typeof r.json.error === 'string' && r.json.error.length > 10 && r.json.error.length < 200 && Boolean(r.json.resetsAt), `${tag} ${cls} ${url}: refusal body ${JSON.stringify(r.json)}`)
      check(Number(r.retryAfter) > 0, `${tag} ${cls} ${url}: no Retry-After`)
      const lookup = r.stmts.map((s, i) => (/FROM user_sessions/.test(s) ? i : -1)).filter((i) => i >= 0).pop()
      check(lookup !== undefined && lookup === r.stmts.length - 1, `${tag} ${cls} ${url}: ${r.stmts.length - 1 - (lookup ?? -1)} D1 statements after the session lookup`)
    } else {
      check(r.status !== 429, `${tag} ${cls} ${url}: served request answered 429`)
    }
  }
}

// The same GET sequence on a fresh isolate in the given mode, on a day seeded at 96 per cent of both allowances.
async function readSequence(world, mode) {
  await seed(world, READ_LIMIT * 0.96, WRITE_LIMIT * 0.96)
  if (mode === 'off') { await world.setSwitches({ governor: 'off' }); await world.restart(); await call(world, 'GET', '/api/auth/bootstrap') } else check(await startIsolate(world, mode, 'black'), `${mode}: the zone black never showed`)
  const out = []
  for (const [cls, url] of PROBES) out.push({ cls, url, r: await call(world, 'GET', url) })
  return out
}

// A write answers with fresh ids and times: its body is compared by success, and its rows read may move by a few between identical runs (rows written may not).
function sameAnswer(a, b, tag, writes = false) {
  check(a.status === b.status, `${tag}: status ${a.status} against ${b.status}`)
  if (writes) check(Boolean(a.json && a.json.success) === Boolean(b.json && b.json.success), `${tag}: success differs`)
  else check(a.text === b.text, `${tag}: the response body differs (${a.text.length} against ${b.text.length} bytes)`)
  const readSlack = writes ? 12 : 0
  // The governor's own flush (one quota_usage upsert, at most a few rows) is the only call observe may add; every other call and row must match.
  const own = b.stmts.filter((s) => /quota_usage/.test(s)).length - a.stmts.filter((s) => /quota_usage/.test(s)).length
  check(Math.abs(own) <= 1, `${tag}: ${own} governor statements in one request`)
  check(b.calls - a.calls === own, `${tag}: ${a.calls} D1 calls against ${b.calls} with ${own} governor statements`)
  // It carries the day's two counters and a row for each route that read much since the last one.
  const routeRows = b.stmts.filter((s) => /INSERT INTO quota_usage/.test(s)).reduce((n, s) => n + Math.max(0, s.split('CURRENT_TIMESTAMP)').length - 3), 0)
  check(routeRows <= 24 && Math.abs(b.rr - a.rr) <= readSlack + 8 * Math.abs(own) + 4 * routeRows && Math.abs(b.rw - a.rw) <= 4 * Math.abs(own) + 2 * routeRows, `${tag}: rows read/written ${a.rr}/${a.rw} against ${b.rr}/${b.rw} with ${own} governor statements`)
  const left = governorFree(a.stmts)
  const right = governorFree(b.stmts)
  check(left.length === right.length && left.every((s, i) => s === right[i]), `${tag}: the statements differ (${left.length} against ${right.length})`)
}

// A stock receiving and a sale, twice, on a new world whose day is seeded at `percent`; the k-th request is compared across worlds.
async function writeSequence(mode, percent, patches, zone) {
  const world = await bootWorld({ tier: 'free', patches })
  try {
    const shapes = writeShapes()
    const sale = shapes.find((s) => s.id === 'w-sale-1-lines')
    const receive = shapes.find((s) => s.id === 'w-fast-stock-in-1-line')
    check(Boolean(sale && receive), 'the write shapes for a sale and a stock receiving are missing')
    await seed(world, (READ_LIMIT * percent) / 100, (WRITE_LIMIT * percent) / 100)
    if (mode === 'off') { await world.setSwitches({ governor: 'off' }); await world.restart(); await call(world, 'GET', '/api/auth/bootstrap') } else check(await startIsolate(world, mode, zone), `${mode} ${percent}%: the zone ${zone} never showed`)
    const run = async (shape) => {
      const prepared = await shape.prepare(world)
      let out
      await shape.run(world, async (method, url, body) => { out = await call(world, method, url, { body }); return { status: out.status, json: out.json, text: '' } }, prepared)
      return out
    }
    const results = []
    for (const [kind, shape] of [['receive', receive], ['sale', sale], ['receive', receive], ['sale', sale], ['receive', receive]]) results.push({ kind, r: await run(shape) })
    return results
  } finally { await world.dispose() }
}

async function main() {
  const mutant = process.env.GOVERNOR_MUTANT || ''
  if (mutant && !MUTANTS[mutant]) throw new Error('unknown mutant ' + mutant)
  const patches = MUTANTS[mutant] || []
  const world = await bootWorld({ tier: 'free', patches })
  try {
    // Switch off: no header, nothing refused, nothing counted, even with a 99 per cent day.
    await seed(world, READ_LIMIT * 0.99, WRITE_LIMIT * 0.99)
    await world.setSwitches({ governor: 'off' })
    await world.restart()
    await call(world, 'GET', '/api/auth/bootstrap')
    for (const [, url] of PROBES) {
      const r = await call(world, 'GET', url)
      check(r.budget === null && r.status !== 429, `switch off: ${url} answered ${r.status} with header ${r.budget}`)
      check(!r.stmts.some((s) => /quota_usage/.test(s)), `switch off: ${url} ran a quota_usage statement`)
    }

    // Shadow and on, both allowances, every edge level.
    for (const mode of ['shadow', 'on']) if (PHASES.has(`matrix-${mode}`)) for (const axis of ['read', 'written']) for (const level of LEVELS) await matrix(world, mode, axis, level)

    if (PHASES.has('observe')) await observePhase(world)
  } finally { await world.dispose() }

  if (PHASES.has('writes')) await writesPhase(patches)
  if (PHASES.has('paid')) await paidPhase(patches)

  console.log(`test-read-budget-admission-native${mutant ? ' [mutant ' + mutant + ']' : ''} [${[...PHASES].join(',')}]: ${reds.length} red`)
  for (const line of reds.slice(0, 40)) console.error('RED ' + line)
  if (reds.length) process.exitCode = 1
}

async function observePhase(world) {
  {
    // Observe is invisible: off against shadow on the same sequence and the same 96 per cent day.
    const off = await readSequence(world, 'off')
    const shadow = await readSequence(world, 'shadow')
    let sameCount = 0
    off.forEach((o, i) => {
      sameAnswer(o.r, shadow[i].r, `observe differential ${o.cls} ${o.url}`)
      sameCount += 1
      check((shadow[i].r.would || 'serve') === (refusedBy.black(o.cls) || 'serve'), `observe differential ${o.url}: would=${shadow[i].r.would}`)
    })
    console.log(`observe differential: ${sameCount} GET requests of classes P/N/H compared off against shadow at 96 per cent`)

    // Only authenticated /api responses carry the header; the public storefront routes carry none.
    await seed(world, READ_LIMIT * 0.5, 0)
    check(await startIsolate(world, 'shadow', 'green'), 'header test: the zone never showed')
    const anon = await call(world, 'GET', '/api/runtime/version', { anon: true })
    const portal = await call(world, 'GET', '/api/portal/config', { anon: true })
    check(anon.budget === null, `an anonymous /api response carried ${anon.budget}`)
    check(portal.budget === null, `a public storefront response carried ${portal.budget}`)

    // The cost of shadow: the same 30 light requests with the switch off and in shadow.
    const light = async (mode) => {
      await seed(world, READ_LIMIT * 0.1, 0)
      await world.setSwitches({ governor: mode === 'shadow' ? 'shadow:0.05' : 'off' })
      await world.restart()
      await call(world, 'GET', '/api/auth/bootstrap')
      let calls = 0
      let rr = 0
      let rw = 0
      for (let i = 0; i < 30; i += 1) { const r = await call(world, 'GET', '/api/settings'); calls += r.calls; rr += r.rr; rw += r.rw }
      return { calls, rr, rw }
    }
    const lightOff = await light('off')
    const lightShadow = await light('shadow')
    console.log(`shadow cost over 30 light requests: +${lightShadow.calls - lightOff.calls} D1 calls, +${lightShadow.rr - lightOff.rr} rows read, +${lightShadow.rw - lightOff.rw} rows written (off: ${lightOff.calls} calls, ${lightOff.rr} read, ${lightOff.rw} written)`)
    check(lightShadow.calls - lightOff.calls <= 3 && lightShadow.rw - lightOff.rw <= 4, `shadow adds ${lightShadow.calls - lightOff.calls} calls and ${lightShadow.rw - lightOff.rw} rows written to 30 requests`)
  }
}

async function writesPhase(patches) {
  // A sale and a stock receiving write exactly what they write at 10 per cent: like with like, the k-th request of a world against the k-th of another.
  const low = await writeSequence('on', 10, patches, 'green')
  const high = await writeSequence('on', 96, patches, 'black')
  const switchOff = await writeSequence('off', 96, patches, 'black')
  const inShadow = await writeSequence('shadow', 96, patches, 'black')
  console.log('rows written per request (on 10%):', low.map((x) => `${x.kind}:${x.r.rw}`).join(' '), '| (on 96%):', high.map((x) => `${x.kind}:${x.r.rw}`).join(' '), '| (off 96%):', switchOff.map((x) => `${x.kind}:${x.r.rw}`).join(' '), '| (shadow 96%):', inShadow.map((x) => `${x.kind}:${x.r.rw}`).join(' '))
  low.forEach((x, k) => {
    check(x.r.status < 300, `${x.kind} #${k} at 10 per cent answered ${x.r.status} ${x.r.text.slice(0, 160)}`)
    check(high[k].r.status < 300, `${x.kind} #${k} at 96 per cent answered ${high[k].r.status} ${high[k].r.text.slice(0, 160)}`)
    sameAnswer(x.r, high[k].r, `${x.kind} #${k}: 10 per cent against 96 per cent (on)`, true)
    sameAnswer(switchOff[k].r, high[k].r, `${x.kind} #${k}: off against on at 96 per cent`, true)
    sameAnswer(switchOff[k].r, inShadow[k].r, `${x.kind} #${k}: off against shadow at 96 per cent`, true)
  })
}

async function paidPhase(patches) {
  // Paid never refuses, however full the day looks.
  const paid = await bootWorld({ tier: 'paid', patches })
  try {
    await seed(paid, 800_000_000, 1_650_000)
    check(await startIsolate(paid, 'on', 'black'), 'paid: the zone black never showed')
    for (const [cls, url] of PROBES.filter(([c]) => c !== 'P')) {
      const r = await call(paid, 'GET', url)
      check(r.status !== 429, `paid: ${cls} ${url} was refused`)
      check(r.would === 'read_budget_reserved', `paid: ${cls} ${url} reported would=${r.would}`)
    }
  } finally { await paid.dispose() }
}

main().catch((error) => { console.error(`test-read-budget-admission-native: crashed: ${error && error.stack}`); process.exitCode = 1 })
