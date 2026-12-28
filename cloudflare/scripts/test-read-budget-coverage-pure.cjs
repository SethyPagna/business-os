#!/usr/bin/env node
// budgets.json against the Worker it guards: every route the bundled Worker registers has a measured shape or a named
// exemption, and a class; every ceiling is within the Free limits, or carries a dated target; every raise is explained.
// The measured shapes are what the three native read-budget files run (cloudflare/scripts/read-budget/).
'use strict'

const assert = require('assert')
const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const { registeredRoutes } = require('./read-budget/routes.cjs')
const { getShapes } = require('./read-budget/shapes.cjs')
const { writeShapes } = require('./read-budget/writes.cjs')
const { seedContext } = require('./read-budget/seed.cjs')
const { getHistoryShapes } = require('./read-budget/ic-history.cjs')
const { loadBudgets, today, FREE_CALL_LIMIT } = require('./read-budget/budgets.cjs')

const ROOT = path.resolve(__dirname, '..', '..')
const BUDGETS_PATH = 'cloudflare/scripts/read-budget/budgets.json'
const RATCHETED = ['rows_max', 'rows_max_analyze', 'rows_written_max', 'cold_calls_max']
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
const CLASSES = new Set(['P', 'N', 'H'])
const HEAVY_ROWS = 50000
const budgets = loadBudgets()
const on = today()
const key = (x) => `${x.method} ${x.route}`
// A shape's "raised" is one note, or an array of notes when several of its fields rose.
const notesOf = (s) => [].concat(s.raised || [])

// What the ratchet finds when `shapes` replace `before`. A ceiling that rose needs a "raised" note for that field naming its old value.
// "lifted" excuses the rise only when the old expect was a refusal: that measured a rejected request, so the new ceilings are the first
// real ones. A shape that was already `ok` and now does more work is a raise.
function ratchetProblems(shapes, before) {
  const problems = []
  for (const s of shapes) {
    const old = before.get(s.id)
    if (!old) continue
    if (s.lifted && old.expect !== 'ok' && JSON.stringify(s.lifted) !== JSON.stringify(old.lifted)) continue
    for (const field of RATCHETED) {
      if (!(s[field] > old[field])) continue
      const note = notesOf(s).find((n) => (n.field || 'rows_max') === field)
      if (!note) problems.push(`${s.id}: ${field} rose from ${old[field]} to ${s[field]} with no "raised" note for it`)
      else if (note.from !== old[field]) problems.push(`${s.id}: raised.from ${note.from} is not the previous ${field} ${old[field]}`)
    }
  }
  return problems
}

// Reads that may stay above the programme's ceiling after its date, each by name and with an end of its own:
//   replaced     only the way back: production runs with the switch on, and the named shape measures the read that is used now ('refused': the switch refuses the old words)
//   switch-due   the cheaper read is built and measured, and waits for its switch
//   unused       no page asks for it
//   rare         asked so seldom that a day of it does not count
const EXCEPTION_DAYS = 92
function exceptionProblems({ programme, passes, shapes }, defs) {
  const { rows_ceiling: ceiling, by, exceptions = [] } = programme
  const rowsOf = new Map(shapes.map((s) => [s.id, Math.max(s.rows_max, s.rows_max_analyze)]))
  const latest = new Date(Date.parse(`${by}T00:00:00Z`) + EXCEPTION_DAYS * 86400e3).toISOString().slice(0, 10)
  const problems = [], seen = new Set()
  for (const e of exceptions) {
    const name = `${e.kind} ${e.switch || ''} ${String(e.reason).slice(0, 40)}`
    const switched = e.kind === 'replaced' || e.kind === 'switch-due'
    if (!switched && !['unused', 'rare'].includes(e.kind)) problems.push(`${name}: unknown kind`)
    if (!(typeof e.reason === 'string' && e.reason.length >= 60 && typeof e.owner === 'string' && /^[a-z-]{3,}$/.test(e.owner))) problems.push(`${name}: needs a reason and an owner`)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(e.until)) || e.until <= by || e.until > latest) problems.push(`${name}: "until" is a day after ${by}, at the latest ${latest}`)
    if (e.kind === 'replaced' && passes.live.switches[e.switch] !== 'on') problems.push(`${name}: production does not run with ${e.switch}`)
    if (switched === Array.isArray(e.shapes)) { problems.push(`${name}: ${switched ? 'names the read that takes over for each shape' : 'is a list of shapes'}`); continue }
    for (const [id, by2] of switched ? Object.entries(e.shapes) : e.shapes.map((x) => [x, null])) {
      if (!(rowsOf.get(id) > ceiling)) problems.push(`${id}: ${rowsOf.has(id) ? 'is under the ceiling: take its exception out' : 'no such shape'}`)
      if (seen.has(id)) problems.push(`${id}: listed twice`)
      seen.add(id)
      if (!switched) continue
      if (by2 === 'refused') { if (e.kind !== 'replaced' || !(defs.get(id)?.without || []).includes(e.switch)) problems.push(`${id}: ${e.switch} does not refuse it`); continue }
      const now = defs.get(by2)
      if (!now || !(now.switches || []).includes(e.switch) || now.url.split('?')[0] !== defs.get(id)?.url.split('?')[0]) problems.push(`${id}: ${by2} is not the same read with ${e.switch} on`)
      else if (!(rowsOf.get(by2) <= ceiling)) problems.push(`${id}: ${by2} is above the ceiling too`)
    }
  }
  return problems
}
const exceptedOn = (programme, day) => new Set((programme.exceptions || []).filter((e) => day < e.until).flatMap((e) => (Array.isArray(e.shapes) ? e.shapes : Object.keys(e.shapes))))

// The budgets before this change: HEAD while the file has uncommitted edits, else its parent commit. Null when git cannot say
// (a shallow checkout, the commit that introduced the file).
function previousBudgets() {
  const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 })
  try {
    const edited = git(['status', '--porcelain', '--', BUDGETS_PATH]).trim() !== ''
    return JSON.parse(git(['show', `${edited ? 'HEAD' : 'HEAD~1'}:${BUDGETS_PATH}`]))
  } catch { return null }
}

let checks = 0
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { checks += 1 }, (e) => { console.error(`FAIL ${name}\n  ${e.message}`); process.exitCode = 1 })
}

async function main() {
  const routes = (await registeredRoutes()).filter((r) => r.method !== 'HEAD')
  const shapes = budgets.shapes
  const exemptions = budgets.exemptions

  await check('budgets.json is well formed: unique ids, known classes, a status and a reason for every exemption', () => {
    assert.strictEqual(new Set(shapes.map((s) => s.id)).size, shapes.length, 'duplicate shape id')
    assert.strictEqual(new Set(exemptions.map(key)).size, exemptions.length, 'duplicate exemption')
    for (const s of shapes) {
      assert.ok(CLASSES.has(s.class), `${s.id}: class ${s.class}`)
      for (const field of ['cold_calls_max', 'rows_max', 'rows_max_analyze', 'rows_written_max', 'status']) assert.ok(Number.isInteger(s[field]) && s[field] >= 0, `${s.id}: ${field}`)
      assert.ok(s.expect === 'ok' || (s.expect && typeof s.expect.refused === 'string'), `${s.id}: expect`)
      assert.strictEqual(s.expect === 'ok', s.status < 400, `${s.id}: expect ${JSON.stringify(s.expect)} does not match status ${s.status}`)
    }
    for (const e of exemptions) assert.ok(CLASSES.has(e.class) && budgets.reasons[e.reason], `${key(e)}: exemption needs a class and a reason listed in "reasons"`)
  })

  await check('every route the Worker registers has a budgeted shape or a named exemption, and each of those is a registered route', () => {
    const registered = new Set(routes.flatMap((r) => (r.method === 'ALL' ? [key(r), ...METHODS.map((m) => `${m} ${r.route}`)] : [key(r)])))
    const budgeted = new Set(shapes.map(key))
    const exempt = new Set(exemptions.map(key))
    const sharedPaths = new Set([...shapes, ...exemptions].map((x) => x.route))
    // A route registered for every method (app.all, a path-level middleware) is covered by any budget on the same path.
    const unbudgeted = routes.filter((r) => !budgeted.has(key(r)) && !exempt.has(key(r)) && !(r.method === 'ALL' && sharedPaths.has(r.route))).map(key)
    assert.deepStrictEqual(unbudgeted, [], `routes with no budget and no exemption (measure a shape, or add an exemption with a reason):\n  ${unbudgeted.join('\n  ')}`)
    const stale = [...shapes.map(key), ...exemptions.map(key)].filter((k) => !registered.has(k))
    assert.deepStrictEqual([...new Set(stale)], [], 'budgets for routes the Worker no longer registers')
    const both = exemptions.filter((e) => budgeted.has(key(e))).map(key)
    assert.deepStrictEqual(both, [], 'a route is both budgeted and exempt')
  })

  await check('the shapes the tests run and the shapes budgeted are the same set', () => {
    // The grouped Inventory Check shapes run on their own world with a check history (read-budget/history-pass.cjs); the id set does not depend on the last page they name.
    const run = [...getShapes(seedContext()), ...getHistoryShapes(), ...writeShapes(seedContext())].map((s) => s.id).sort()
    assert.deepStrictEqual(shapes.map((s) => s.id).sort(), run)
  })

  await check('class H exactly when the ceiling is above 50,000 rows or the shape is long-range; P stays under it', () => {
    const longRange = new Set(getShapes(seedContext()).filter((s) => s.longRange).map((s) => s.id))
    for (const s of shapes) {
      const heavy = s.rows_max > HEAVY_ROWS || s.rows_max_analyze > HEAVY_ROWS || longRange.has(s.id)
      assert.strictEqual(s.class === 'H', heavy, `${s.id}: class ${s.class}, rows_max ${s.rows_max}, analyze ${s.rows_max_analyze}, long range ${longRange.has(s.id)}`)
    }
  })

  await check('a ceiling above 50 cold calls carries a dated target, and from its date the target binds', () => {
    for (const s of shapes) {
      assert.strictEqual(s.cold_calls_max > FREE_CALL_LIMIT, Boolean(s.target), `${s.id}: cold_calls_max ${s.cold_calls_max}, target ${JSON.stringify(s.target)}`)
      if (!s.target) continue
      assert.ok(s.target.cold_calls_max <= 45 && /^P\d\.\d/.test(s.target.slice) && /^\d{4}-\d{2}-\d{2}$/.test(s.target.by), `${s.id}: malformed target`)
      if (on >= s.target.by) assert.ok(s.cold_calls_max <= s.target.cold_calls_max, `${s.id}: ${s.target.slice} was due ${s.target.by}: ${s.cold_calls_max} cold calls, target ${s.target.cold_calls_max}`)
    }
  })

  await check('each GET pass is data in budgets.json "passes": a tier and switches that name a known switch and state; the gate says what each certifies', () => {
    const KNOWN = new Set([...fs.readFileSync(path.join(ROOT, 'cloudflare', 'src', 'lib', 'readSwitches.ts'), 'utf8').matchAll(/KNOWN_READ_SWITCHES = \[([^\]]*)\]/g)][0][1].match(/'[a-z_0-9]+'/g).map((x) => x.slice(1, -1)))
    assert.ok(KNOWN.has('ic_simple') && KNOWN.has('report_atomic'), 'the known switch list was read')
    assert.ok(!('switches' in budgets), 'switches live in passes.<name>.switches only, so one flip edits one place')
    assert.deepStrictEqual(Object.keys(budgets.passes).sort(), ['free', 'live'])
    for (const [name, pass] of Object.entries(budgets.passes)) {
      assert.ok(['free', 'paid'].includes(pass.tier), `${name}: tier ${pass.tier}`)
      for (const [sw, state] of Object.entries(pass.switches)) assert.ok(KNOWN.has(sw) && ['on', 'off'].includes(state), `${name}: unknown switch or state ${sw}=${state}`)
    }
    for (const s of shapes) assert.ok(!('switches' in s), `${s.id}: switches are stored once for a whole GET pass (budgets.json "passes"), not per shape`)
    console.log(`read-budget: free pass (${budgets.passes.free.tier}) ${JSON.stringify(budgets.passes.free.switches)}, ceilings in "shapes"; live pass (${budgets.passes.live.tier}) ${JSON.stringify(budgets.passes.live.switches)}, cold calls <= ${budgets.passes.live.cold_calls_max}; write shapes with call_counting on`)
  })

  await check('the live pass: a ceiling within the Free limit, and every known failure names a shape, a reason, and a count over the ceiling', () => {
    const live = budgets.passes.live
    assert.ok(Number.isInteger(live.cold_calls_max) && live.cold_calls_max <= 45, 'the live ceiling is at most 45 calls (the audit rule)')
    const ids = new Set(getShapes(seedContext()).map((s) => s.id))
    const seen = new Set()
    for (const k of live.known_failures) {
      assert.ok(ids.has(k.id) && !seen.has(k.id), `${k.id}: not a GET shape, or listed twice`)
      seen.add(k.id)
      assert.ok(Number.isInteger(k.cold_calls) && k.cold_calls > live.cold_calls_max, `${k.id}: a known failure is over the ceiling (${k.cold_calls})`)
      assert.ok(typeof k.reason === 'string' && k.reason.length >= 30, `${k.id}: a known failure says why it is allowed and what fixes it`)
    }
    console.log(`read-budget: ${live.known_failures.length} known live-state failures: ${live.known_failures.map((k) => `${k.id} ${k.cold_calls}`).join(', ') || 'none'}`)
  })

  const defs = new Map(getShapes(seedContext()).map((s) => [s.id, s]))
  await check('an exception to the 100,000 rows names its kind, reason, owner and end, and holds for a shape that needs it', () => {
    assert.deepStrictEqual(exceptionProblems(budgets, defs), [])
    // Each rule, broken once on a copy.
    const broken = (label, change) => {
      const copy = structuredClone(budgets)
      change(copy.programme.exceptions, copy)
      assert.ok(exceptionProblems(copy, defs).length > 0, `not caught: ${label}`)
    }
    const of = (list, kind) => list.find((e) => e.kind === kind)
    const first = (e) => Object.keys(e.shapes)[0]
    broken('a kind nobody knows', (list) => { list[0].kind = 'later' })
    broken('no reason', (list) => { list[0].reason = 'slow' })
    broken('no owner', (list) => { delete list[0].owner })
    broken('no end', (list) => { delete list[0].until })
    broken('an end a year away', (list) => { list[0].until = '2027-12-31' })
    broken('a shape listed twice', (list) => { of(list, 'rare').shapes.push(of(list, 'unused').shapes[0]) })
    broken('a shape that came under the ceiling', (list) => { of(list, 'rare').shapes.push('auth-me') })
    broken('a shape that is gone', (list) => { of(list, 'rare').shapes.push('nothing') })
    broken('replaced by a switch that is off in production', (list) => { of(list, 'switch-due').kind = 'replaced' })
    broken('a switch that does not refuse the read', (list) => { const e = of(list, 'replaced'); e.shapes[first(e)] = 'refused' })
    broken('another read as the successor', (list) => { const e = of(list, 'switch-due'); e.shapes[first(e)] = 'auth-me' })
    broken('the successor grew above the ceiling', (list, copy) => { const e = of(list, 'switch-due'); copy.shapes.find((s) => s.id === e.shapes[first(e)]).rows_max = 100001 })
  })

  await check('from the programme date every shape reads at most 100,000 rows, but for the exceptions whose end has not come', () => {
    const { rows_ceiling: ceiling, by, exceptions } = budgets.programme
    const above = (day) => shapes.filter((s) => Math.max(s.rows_max, s.rows_max_analyze) > ceiling && !exceptedOn(budgets.programme, day).has(s.id)).map((s) => `${s.id} ${Math.max(s.rows_max, s.rows_max_analyze)}`)
    for (const e of exceptions) console.log(`read-budget: ${Object.keys(e.shapes).length} ${e.kind}${e.switch ? ` (${e.switch})` : ''} until ${e.until}, ${e.owner}: ${e.reason}`)
    const day = on > by ? on : by
    assert.deepStrictEqual(above(day), [], `due ${day}, ceiling ${ceiling}:\n  ${above(day).join('\n  ')}`)
    // An exception ends by itself.
    for (const e of exceptions) assert.strictEqual(above(e.until).length > 0, true, `${e.until}: the exception goes on after its end`)
  })

  await check('a Free-config refusal names the slice that lifts it, and a raised ceiling says why (printed for the reviewer)', () => {
    const refused = shapes.filter((s) => s.expect !== 'ok' && s.method !== 'GET')
    for (const s of refused) assert.ok(s.expect.until === null || /^P\d\.\d/.test(s.expect.until), `${s.id}: until`)
    console.log(`read-budget: ${refused.filter((s) => s.expect.until).length} write shapes refused on the Free config until a named slice: ${refused.filter((s) => s.expect.until).map((s) => `${s.id}->${s.expect.until}`).join(', ') || 'none'}`)
    for (const s of shapes.filter((x) => x.raised)) for (const note of notesOf(s)) {
      assert.ok(Number.isInteger(note.from) && typeof note.reason === 'string' && note.reason.length > 8, `${s.id}: raised needs from and reason`)
      const field = note.field || 'rows_max'
      console.log(`RAISED ${s.id} ${field}: ${note.from} -> ${s[field]}. ${note.reason}`)
    }
    // A shape that was a refusal and now carries the request is re-measured, not raised: its ceilings are the first real ones, so the
    // ratchet below skips it. The note names the slice and what the request used to be.
    for (const s of shapes.filter((x) => x.lifted)) {
      assert.ok(/^(P\d\.\d|W\d)/.test(s.lifted.slice) && typeof s.lifted.was === 'string' && s.lifted.was.length > 8, `${s.id}: lifted needs a slice and a "was"`)
      console.log(`LIFTED ${s.id} by ${s.lifted.slice}: was ${s.lifted.was}`)
    }
  })

  await check('ratchet: no ceiling went up against the previous budgets without a "raised" note that names the old value', () => {
    const previous = previousBudgets()
    if (!previous) return console.log('read-budget: no previous budgets.json to compare with (new file or shallow checkout); ratchet not checked')
    assert.deepStrictEqual(ratchetProblems(shapes, new Map(previous.shapes.map((s) => [s.id, s]))), [])
  })

  await check('the ratchet itself: "lifted" excuses a rise only on a former refusal; a raise names every field that rose and its old value', () => {
    const refusal = { id: 'a', expect: { refused: 'x', until: 'P1.1' }, rows_max: 10, rows_max_analyze: 10, rows_written_max: 5, cold_calls_max: 8 }
    const ok = { ...refusal, expect: 'ok' }
    const rose = { rows_max: 20, rows_max_analyze: 20, rows_written_max: 9, cold_calls_max: 15 }
    const lifted = { slice: 'P1.1', was: 'refused for the statement count' }
    const run = (now, old) => ratchetProblems([now], new Map([[old.id, old]]))
    assert.deepStrictEqual(run({ ...ok, ...rose, lifted }, refusal), [], 'a refusal that is now carried is re-measured')
    assert.strictEqual(run({ ...ok, ...rose, lifted }, ok).length, 4, 'an ok shape that does more work is a raise, "lifted" does not excuse it (all four fields)')
    assert.strictEqual(run({ ...ok, ...rose }, refusal).length, 4, 'a refusal that is now carried without a "lifted" note is a raise')
    const notes = [['cold_calls_max', 8], ['rows_max', 10], ['rows_max_analyze', 10], ['rows_written_max', 5]].map(([field, from]) => ({ field, from, reason: 'twice the work per request' }))
    assert.deepStrictEqual(run({ ...ok, ...rose, raised: notes }, ok), [], 'one note per field that rose is enough')
    assert.deepStrictEqual(run({ ...ok, ...rose, raised: notes.slice(0, 3) }, ok), [`a: rows_written_max rose from 5 to 9 with no "raised" note for it`])
    assert.strictEqual(run({ ...ok, ...rose, raised: notes.map((n) => ({ ...n, from: n.from + 1 })) }, ok).length, 4, 'a note must name the previous value')
    assert.deepStrictEqual(run({ ...ok, ...rose, raised: { ...notes[1] } }, { ...ok, cold_calls_max: 15, rows_max_analyze: 20, rows_written_max: 9 }), [], 'a single note object still works')
  })

  if (process.exitCode) console.error(`test-read-budget-coverage-pure: FAILED (${checks} passed)`)
  else console.log(`test-read-budget-coverage-pure: ${checks} checks passed`)
}

main().catch((e) => { console.error(`test-read-budget-coverage-pure: crashed: ${e && e.stack}`); process.exitCode = 1 })
