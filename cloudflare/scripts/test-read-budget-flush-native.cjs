'use strict'
// The daily allowance governor's counting half (lib/readBudgetCount.ts) on the real thing: the Worker bundle in workerd with its real D1 (the read-budget
// world), requests sent through the counting proxy, whose per-request x-d1-rr / x-d1-rw are D1's own meta.rows_read / rows_written.
// The mode is followed by a test-only middleware patched into the bundle (the admission middleware that does it for real is the next slice): it calls
// governorCounter.followMode and answers an x-gov header with the isolate's mode, pending and learned usage. What it pins:
//  * the upsert with RETURNING works through .all() on real D1, and 20 concurrent upserts lose nothing;
//  * counts are D1's meta rows, not statement counts: quota_usage + the isolate's pending rows equal the sum of the proxy's rows of every counted request;
//  * a flush adds, never replaces, across two isolates (every flush statement's bound delta sums to the table);
//  * the flush is skipped when the invocation has no room and its delta survives into the next one;
//  * a failed flush is swallowed (the request still answers) and the retry carries the delta;
//  * the UTC rollover starts a new row; a runBackground job (the shift-overview drain) runs inside the counted total;
//  * switch off: zero governor statements, zero quota_usage rows, zero pending.
// Mutants (GOVERNOR_MUTANT=<name>, each must be RED): upsert_replaces, count_while_off, statements_not_rows.
// Run (from cloudflare/): RUNNER_TEMP=<scratch> node scripts/test-read-budget-flush-native.cjs
const fs = require('node:fs')
const path = require('node:path')
const { bootWorld, ORIGIN } = require('./read-budget/world.cjs')

const FOLLOW = [
  // The world pins the Worker's clock by replacing Date after the modules load, and the counter keeps the Date.now it saw at load: read it late here.
  { name: 'late-clock', file: 'src/lib/readBudgetCount.ts', from: 'const now = options.now || Date.now', to: 'const now = options.now || (() => Date.now())' },
  { name: 'follow-import', file: 'src/index.ts', from: "import './lib/readBudgetCount'", to: "import { governorCounter } from './lib/readBudgetCount'" },
  {
    name: 'follow-middleware', file: 'src/index.ts', from: "app.use('/api/*', callCountingMiddleware)",
    to: "app.use('/api/*', callCountingMiddleware)\napp.use('/api/*', async (c, next) => {\n  await governorCounter.followMode(c.env)\n  await next()\n  const p = governorCounter.pending()\n  const u = governorCounter.usage()\n  const v = `${governorCounter.mode()}|${p.read}|${p.written}|${u ? u.read + ':' + u.written : '-'}|${governorCounter.learnedOff()}`\n  try { c.res.headers.set('x-gov', v) } catch { c.res = new Response(c.res.body, c.res); c.res.headers.set('x-gov', v) }\n})",
  },
]
const MUTANTS = {
  upsert_replaces: [{ name: 'upsert-replaces', file: 'src/lib/readBudgetCount.ts', from: 'SET used = used + excluded.used', to: 'SET used = excluded.used' }],
  count_while_off: [{ name: 'count-while-off', file: 'src/lib/readBudgetCount.ts', from: "    if (learnedOff()) return\n    if (lastFlushAt === 0)", to: '    if (lastFlushAt === 0)' }],
  statements_not_rows: [{ name: 'statements-not-rows', file: 'src/lib/readBudgetCount.ts', from: 'note(acc.rowsRead, acc.rowsWritten)', to: 'note(acc.statements, acc.statements)' }],
}
const ROOM = 2
const ROOM_PATCH = [{ name: 'room', file: 'src/lib/planTier.ts', from: 'governorFlushMaxCalls: 45,', to: `governorFlushMaxCalls: ${ROOM},` }]
const FLUSH_HEAD = 'INSERT INTO quota_usage'
const RESOURCES = ['d1_rows_read', 'd1_rows_written']
const CANDIDATES = ['/api/auth/me', '/api/branches', '/api/settings', '/api/categories', '/api/units', '/api/customers?page=1&pageSize=5', '/api/inventory/summary', '/api/sales?page=1&pageSize=5', '/api/products/search?q=a&pageSize=20']

const reds = []
const check = (ok, message) => { if (!ok) reds.push(message) }
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10)

async function call(world, url, { clock } = {}) {
  const headers = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: ORIGIN, cookie: world.cookie, 'x-budget-miss': '1', ...(clock ? { 'x-budget-clock': String(clock) } : {}) }
  const response = await world.mf.dispatchFetch(ORIGIN + url, { method: 'GET', headers })
  await response.text()
  const h = (name) => response.headers.get(name)
  const [mode, pr, pw, usage, learnedOff] = String(h('x-gov') || 'none|0|0|-|false').split('|')
  const stmts = ((await world.last()).stmts || [])
  const flushes = stmts.filter((s) => String(s.raw).startsWith(FLUSH_HEAD)).map((s) => ({ read: Number(s.values[3]), written: Number(s.values[4]), day: s.values[2], sql: s.raw }))
  return { url, status: response.status, calls: Number(h('x-d1-calls')), statements: Number(h('x-d1-statements')), rr: Number(h('x-d1-rr')), rw: Number(h('x-d1-rw')), mode, pr: Number(pr), pw: Number(pw), usage, learnedOff: learnedOff === 'true', flushes, stmts }
}
const table = async (world, day) => {
  const rows = (await world.db.prepare(`SELECT resource, window_key, used FROM quota_usage WHERE resource IN (?, ?)${day ? ' AND window_key = ?' : ''}`).bind(...RESOURCES, ...(day ? [day] : [])).all()).results
  const sum = (resource) => rows.filter((r) => r.resource === resource).reduce((a, r) => a + Number(r.used), 0)
  return { rows, read: sum('d1_rows_read'), written: sum('d1_rows_written') }
}

// One isolate's record: every request since it started (what it meets before it has learned the mode is kept and counted too), and every successful flush's bound delta.
function ledger() { return { counted: [], flushed: { read: 0, written: 0 }, attempts: 0 } }
async function send(world, led, url, opts) {
  const before = await table(world)
  const r = await call(world, url, opts)
  led.counted.push(r)
  const after = await table(world)
  for (const f of r.flushes) {
    led.attempts += 1
    if (after.read !== before.read || after.written !== before.written) { led.flushed.read += f.read; led.flushed.written += f.written }
  }
  return r
}
async function learn(world, led) {
  await send(world, led, '/api/auth/bootstrap')
  for (let i = 0; i < 6; i += 1) { const r = await send(world, led, '/api/settings'); if (r.mode !== 'off') return true }
  return false
}
// quota_usage plus what the isolate still holds equals everything the proxy saw since the isolate started.
async function reconcile(world, led, label) {
  const sumR = led.counted.reduce((a, r) => a + r.rr, 0)
  const sumW = led.counted.reduce((a, r) => a + r.rw, 0)
  const probe = await send(world, led, '/api/auth/me')
  const t = await table(world)
  check(t.read + probe.pr === sumR, `${label}: read rows ${t.read} in the table + ${probe.pr} pending != ${sumR} the proxy counted`)
  check(t.written + probe.pw === sumW, `${label}: written rows ${t.written} in the table + ${probe.pw} pending != ${sumW} the proxy counted`)
  return { t, probe, sumR, sumW }
}

async function main() {
  const mutant = process.env.GOVERNOR_MUTANT || ''
  if (mutant && !MUTANTS[mutant]) throw new Error('unknown mutant ' + mutant)
  const patches = [...FOLLOW, ...(MUTANTS[mutant] || [])]
  const world = await bootWorld({ tier: 'free', patches })
  try {
    await world.db.prepare('DELETE FROM quota_usage WHERE resource IN (?, ?)').bind(...RESOURCES).run()

    // 1. The upsert with RETURNING through .all() on real D1, and concurrent upserts.
    const GOVERNOR_SQL = /export const GOVERNOR_FLUSH_SQL = `([^`]+)`/.exec(fs.readFileSync(path.join(__dirname, '../src/lib/readBudgetCount.ts'), 'utf8'))[1]
    const upsert = (read, written) => world.db.prepare(GOVERNOR_SQL).bind(RESOURCES[0], RESOURCES[1], '1999-01-01', read, written).all()
    const first = await upsert(10, 3)
    check(first.results.length === 2, `RETURNING through .all() gave ${first.results.length} rows, not 2`)
    check(first.results.find((r) => r.resource === RESOURCES[0])?.used === 10, 'RETURNING does not show the first read total')
    const second = await upsert(5, 1)
    check(second.results.find((r) => r.resource === RESOURCES[0])?.used === 15 && second.results.find((r) => r.resource === RESOURCES[1])?.used === 4, 'a second upsert did not add to the first')
    check(Number(second.meta.rows_written) > 0, 'the upsert reports no rows_written in its meta')
    await Promise.all(Array.from({ length: 20 }, () => upsert(1, 1)))
    const concurrent = await table(world, '1999-01-01')
    check(concurrent.read === 35 && concurrent.written === 24, `20 concurrent upserts: ${concurrent.read}/${concurrent.written}, expected 35/24`)
    await world.db.prepare("DELETE FROM quota_usage WHERE window_key = '1999-01-01'").run()

    // 2. Switch off first: nothing is counted, nothing written.
    await world.setSwitches({ governor: 'off' })
    await world.restart()
    const offCalls = [...CANDIDATES.slice(0, 5), ...CANDIDATES.slice(0, 3)]
    const offFlushes = []
    let offLearned = false
    for (const url of offCalls) {
      const r = await call(world, url)
      offFlushes.push(...r.flushes)
      // Kept in memory until the isolate has learned the switch, then dropped.
      check(r.mode === 'off' && (!r.learnedOff || (r.pr === 0 && r.pw === 0)), `switch off: ${url} left mode ${r.mode} pending ${r.pr}/${r.pw}`)
      offLearned = offLearned || r.learnedOff
    }
    check(offLearned, 'switch off: the isolate never learned it')
    const offFar = await call(world, '/api/settings', { clock: Date.now() + 10 * 60_000 })
    check(offFar.mode === 'off' && offFar.pr === 0 && offFar.flushes.length === 0, 'switch off: a request ten minutes later counted or flushed')
    check(offFlushes.length === 0 && (await table(world)).rows.length === 0, 'switch off: a governor row or statement exists')

    // 3. Shadow: learn the mode on a fresh isolate, count, flush, reconcile.
    await world.setSwitches({ governor: 'shadow:0.05' })
    await world.restart()
    const a = ledger()
    check(await learn(world, a), 'shadow: the isolate never learned the mode')
    const mixed = []
    for (const url of CANDIDATES) mixed.push(await send(world, a, url))
    check(mixed.some((r) => r.statements !== r.rr) && mixed.some((r) => r.rr > 0), 'the requests do not tell statement counts from rows')
    check(mixed.every((r) => r.mode === 'shadow'), 'shadow: a request after the learning was not in shadow')
    await reconcile(world, a, 'shadow, before any flush')

    // 4. A flush by time, with the shift-overview drain (a runBackground job) in the same counted total.
    const t1 = Date.now() + 120_000
    const flushed = await send(world, a, '/api/settings', { clock: t1 })
    check(flushed.flushes.length === 1, `time flush: ${flushed.flushes.length} upserts in the request`)
    check(flushed.stmts.some((s) => /telegram_scheduled_sends/.test(String(s.raw))), 'the shift-overview drain (runBackground) did not run in the request, so no background job was in the total')
    const afterFlush = await reconcile(world, a, 'after a time flush')
    check(afterFlush.t.read === a.flushed.read && afterFlush.t.written === a.flushed.written, `the table ${afterFlush.t.read}/${afterFlush.t.written} != the sum of flush deltas ${a.flushed.read}/${a.flushed.written}`)
    check(flushed.flushes[0]?.day === dayOf(t1), 'the flush row is not the request clock\'s UTC day')
    check(afterFlush.t.read > 0, 'the flush wrote nothing')

    // 5. A failed flush is swallowed and the retry carries it.
    await world.db.prepare("CREATE TRIGGER gov_fail BEFORE INSERT ON quota_usage WHEN NEW.resource IN ('d1_rows_read', 'd1_rows_written') BEGIN SELECT RAISE(ABORT, 'synthetic'); END").run()
    const tableBefore = await table(world)
    const t2 = t1 + 120_000
    const failing = await send(world, a, '/api/settings', { clock: t2 })
    check(failing.status === 200, `a failing flush changed the response: ${failing.status}`)
    check(failing.flushes.length === 1, 'the failing flush was not attempted')
    const tableAfterFail = await table(world)
    check(tableAfterFail.read === tableBefore.read && tableAfterFail.written === tableBefore.written, 'a failed flush changed the table')
    const kept = await send(world, a, '/api/settings', { clock: t2 + 1000 })
    check(kept.pr >= failing.rr - 1 && kept.pr > 0, `the failed delta was not kept (pending ${kept.pr})`)
    await world.db.prepare('DROP TRIGGER gov_fail').run()
    const retried = await send(world, a, '/api/settings', { clock: t2 + 125_000 })
    check(retried.flushes.length === 1 && retried.flushes[0].read >= kept.pr, `the retry carried ${retried.flushes[0]?.read}, less than the kept ${kept.pr}`)
    await reconcile(world, a, 'after the failed flush and its retry')

    // 6. The UTC rollover.
    const tomorrow = Date.parse(dayOf(Date.now() + 86_400_000) + 'T00:00:00Z') + 3_600_000
    const rows0 = (await table(world)).rows.length
    const rolled = await send(world, a, '/api/settings', { clock: tomorrow })
    check(rolled.flushes.length === 1 && rolled.flushes[0].day === dayOf(tomorrow), 'the rollover flush did not name the new UTC day')
    const rows1 = await table(world)
    check(rows1.rows.length > rows0 && rows1.rows.some((r) => r.window_key === dayOf(tomorrow)), 'the rollover did not start a new row')
    await reconcile(world, a, 'after the UTC rollover')
    check((await table(world)).rows.filter((r) => r.window_key !== dayOf(tomorrow)).every((r) => r.used > 0), 'yesterday\'s row was disturbed')

    // 7. A second isolate on the same rows adds to them; none of the first isolate's flushed rows is lost.
    const before = await table(world)
    await world.restart()
    const b = ledger()
    check(await learn(world, b), 'isolate two never learned the mode')
    for (const url of CANDIDATES.slice(0, 4)) await send(world, b, url)
    const t3 = tomorrow + 200_000
    await send(world, b, '/api/settings', { clock: t3 })
    const final = await table(world)
    const sumFlushed = { read: a.flushed.read + b.flushed.read, written: a.flushed.written + b.flushed.written }
    check(b.flushed.read > 0, 'isolate two never flushed')
    check(final.read === sumFlushed.read && final.written === sumFlushed.written, `two isolates: the table ${final.read}/${final.written} != the sum of both isolates' flush deltas ${sumFlushed.read}/${sumFlushed.written}`)
    check(final.read >= before.read + b.flushed.read, 'isolate two replaced rows instead of adding')
  } finally { await world.dispose() }

  // 8. The call ceiling: a request over it skips the flush and keeps the delta; the next with room carries it.
  const room = await bootWorld({ tier: 'free', patches: [...FOLLOW, ...ROOM_PATCH, ...(MUTANTS[mutant] || [])], switches: { governor: 'shadow:0.05' } })
  try {
    await room.db.prepare('DELETE FROM quota_usage WHERE resource IN (?, ?)').bind(...RESOURCES).run()
    await room.restart()
    const led = ledger()
    check(await learn(room, led), 'room world: the mode was never learned')
    const probes = []
    for (const url of CANDIDATES) probes.push(await send(room, led, url))
    const light = probes.find((r) => r.calls <= ROOM && r.status === 200)
    const heavy = probes.find((r) => r.calls > ROOM && r.status === 200)
    check(Boolean(light && heavy), `room world: no light (<= ${ROOM} calls) and heavy (> ${ROOM}) request among the candidates (${probes.map((r) => r.calls).join(',')})`)
    if (light && heavy) {
      const base = Date.now() + 300_000
      const skipped = await send(room, led, heavy.url, { clock: base })
      check(skipped.flushes.length === 0, 'a request over the call ceiling still flushed')
      const next = await send(room, led, light.url, { clock: base + 1000 })
      check(next.flushes.length === 1, `the request with room did not flush (calls ${next.calls})`)
      check(next.flushes[0] && next.flushes[0].read >= skipped.rr, `the skipped request's rows (${skipped.rr}) were not in the next flush (${next.flushes[0]?.read})`)
      await reconcile(room, led, 'room world')
    }
  } finally { await room.dispose() }

  console.log(`test-read-budget-flush-native${mutant ? ' [mutant ' + mutant + ']' : ''}: ${reds.length} red`)
  for (const line of reds) console.error('RED ' + line)
  if (reds.length) process.exitCode = 1
}

main().catch((error) => { console.error(`test-read-budget-flush-native: crashed: ${error && error.stack}`); process.exitCode = 1 })
