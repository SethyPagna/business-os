'use strict'
// The daily report's range rule (GET /api/sales/daily-report; the report has no stored reader, so its cost is bounded by the days it may span):
//   no start -> the plan's default span ending at the end; no end -> today; a span over the plan's maximum -> a refusal that names the days and the maximum, never a cut;
//   a start after the end and a calendar-impossible date behave as before; the limits come from lib/planTier.ts; the route applies the resolved range and echoes it.
// Mutants (scratch copies of the source in memory): a silent clamp; the maximum written as a number instead of read from the plan; a route that sends the raw dates to the series.
// Run (from cloudflare/): node scripts/test-sales-daily-report-range-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { createLoader, SRC } = require('./harness/sales-daily-load.cjs')

const loader = createLoader()
const tiers = loader.src('lib/planTier.ts')
const FILE = path.join(SRC, 'lib', 'dailyReportRange.ts')
const source = fs.readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n')
const compile = (text) => {
  const { outputText } = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: FILE })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', outputText)(mod.exports, require, mod)
  return mod.exports
}
const PLAN_FILE = path.join(SRC, 'lib', 'planTier.ts')
const planSource = fs.readFileSync(PLAN_FILE, 'utf8').replace(/\r\n/g, '\n')
const mutate = (name, from, to) => {
  assert.ok(source.includes(from), `${name}: the mutant anchor exists`)
  return compile(source.split(from).join(to))
}
const real = compile(source)
const TODAY = '2026-12-02'
const back = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) - n * 86400e3).toISOString().slice(0, 10)
const tier = (name) => { tiers.__resetPlanTierCacheForTests(); return tiers.getPlanLimits({ PLAN_TIER: name }) }
const FREE = tier('free'), PAID = tier('paid')
let passed = 0
const check = (name, run) => { run(); passed += 1; console.log(`PASS ${name}`) }

const FREE_MAX = 62, PAID_MAX = 1000
function table(impl, label, plans = [['Free', FREE, FREE_MAX], ['Paid', PAID, PAID_MAX]]) {
  for (const [name, limits, max] of plans) {
    const at = (s, e) => impl.resolveDailyReportRange(s, e, TODAY, limits)
    assert.equal(limits.dailyReportMaxDays, max, `${label}: the ${name} maximum comes from the plan table`)
    assert.equal(limits.dailyReportDefaultDays, 31)
    assert.deepEqual(at('', ''), { ok: true, startDate: back(TODAY, 30), endDate: TODAY, days: 31 }, `${label} ${name}: undated`)
    assert.deepEqual(at(back(TODAY, 9), ''), { ok: true, startDate: back(TODAY, 9), endDate: TODAY, days: 10 }, `${label} ${name}: only a start`)
    assert.deepEqual(at('', '2026-03-31'), { ok: true, startDate: '2026-03-01', endDate: '2026-03-31', days: 31 }, `${label} ${name}: only an end`)
    assert.deepEqual(at(TODAY, TODAY), { ok: true, startDate: TODAY, endDate: TODAY, days: 1 }, `${label} ${name}: one day`)
    assert.deepEqual(at(back(TODAY, max - 1), TODAY), { ok: true, startDate: back(TODAY, max - 1), endDate: TODAY, days: max }, `${label} ${name}: exactly the maximum`)
    assert.deepEqual(at(back(TODAY, max), TODAY), { ok: false, reason: 'too_long', days: max + 1, maxDays: max }, `${label} ${name}: one over the maximum is refused`)
    assert.deepEqual(at('2000-01-01', ''), { ok: false, reason: 'too_long', days: Math.round((Date.parse(`${TODAY}T00:00:00Z`) - Date.parse('2000-01-01T00:00:00Z')) / 86400e3) + 1, maxDays: max }, `${label} ${name}: a long start with no end`)
    assert.deepEqual(at('2026-12-05', TODAY), { ok: true, startDate: '2026-12-05', endDate: TODAY, days: -2 }, `${label} ${name}: a start after the end passes through`)
    assert.deepEqual(at('2026-02-31', TODAY), { ok: false, reason: 'invalid_date' }, `${label} ${name}: an impossible start`)
    assert.deepEqual(at('', '2026-13-01'), { ok: false, reason: 'invalid_date' }, `${label} ${name}: an impossible end`)
    assert.deepEqual(at('2024-02-29', '2024-02-29'), { ok: true, startDate: '2024-02-29', endDate: '2024-02-29', days: 1 }, `${label} ${name}: a leap day`)
  }
}

check('the rule over the table, on both plans', () => table(real, 'real'))

check('the route applies the resolved range, refuses with a code, and echoes it', () => {
  const route = fs.readFileSync(path.join(SRC, 'routes', 'sales.ts'), 'utf8').replace(/\r\n/g, '\n')
  const handler = (text) => text.slice(text.indexOf("app.get('/daily-report'"), text.indexOf("app.get('/day-report'"))
  const body = handler(route)
  assert.ok(body.includes('resolveDailyReportRange(startDate, endDate, businessToday(), getPlanLimits(c.env))'), 'the limits are the plan\'s')
  assert.ok(body.includes("code: 'daily_report_range_too_long'") && body.includes('maxDays: range.maxDays') && body.includes('}, 400)'))
  assert.ok(body.includes('startDate: range.startDate') && body.includes('endDate: range.endDate') && body.includes('return c.json({ startDate: range.startDate, endDate: range.endDate,'))
  assert.equal(/startDate: startDate \|\| null/.test(body), false, 'the raw dates never reach the series')
  const bad = route.replace('startDate: range.startDate,\n    endDate: range.endDate,', 'startDate: startDate || null,\n    endDate: endDate || null,')
  assert.notEqual(bad, route, 'the route mutant applies')
  assert.ok(/startDate: startDate \|\| null/.test(handler(bad)), 'MUTANT: raw dates to the series is caught by the same assertion')
})

check('MUTANT: a silent clamp is red', () => {
  const clamp = mutate('clamp', "if (days > limits.dailyReportMaxDays) return { ok: false, reason: 'too_long', days, maxDays: limits.dailyReportMaxDays }", 'if (days > limits.dailyReportMaxDays) return { ok: true, startDate: isoOf(endAt - (limits.dailyReportMaxDays - 1) * DAY_MS), endDate: end, days: limits.dailyReportMaxDays }')
  assert.throws(() => table(clamp, 'clamp'), /one over the maximum is refused/)
})

check('MUTANT: the maximum not read from the plan is red on the other plan', () => {
  const fixedFree = mutate('fixed max (Free\'s number)', 'limits.dailyReportMaxDays', String(FREE_MAX))
  assert.throws(() => table(fixedFree, 'fixed'), /Paid: exactly the maximum/)
  const fixedPaid = mutate('fixed max (Paid\'s number)', 'limits.dailyReportMaxDays', String(PAID_MAX))
  assert.throws(() => table(fixedPaid, 'fixed'), /Free: one over the maximum is refused/)
})

check('MUTANT: an off-by-one at the boundary is red on both plans', () => {
  const anchor = 'if (days > limits.dailyReportMaxDays)'
  assert.throws(() => table(mutate('refuses the maximum', anchor, 'if (days >= limits.dailyReportMaxDays)'), 'refuses the maximum'), /Free: exactly the maximum/)
  assert.throws(() => table(mutate('allows one over', anchor, 'if (days > limits.dailyReportMaxDays + 1)'), 'allows one over'), /Free: one over the maximum is refused/)
})

const planMutant = (from, to) => {
  assert.ok(planSource.includes(from), 'the plan mutant anchor exists')
  const { outputText } = ts.transpileModule(planSource.split(from).join(to), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: PLAN_FILE })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', outputText)(mod.exports, require, mod)
  mod.exports.__resetPlanTierCacheForTests()
  return mod.exports
}
const planLimits = (planModule, name) => { planModule.__resetPlanTierCacheForTests(); return planModule.getPlanLimits({ PLAN_TIER: name }) }
const planTable = (planModule) => [['Free', planLimits(planModule, 'free'), FREE_MAX], ['Paid', planLimits(planModule, 'paid'), PAID_MAX]]

check('the Free maximum is the measured whole-month number and the Paid one is unchanged; the boundary answers on both plans', () => {
  table(real, 'plan table', planTable(tiers))
  assert.equal(FREE.dailyReportMaxDays, 62)
  assert.equal(PAID.dailyReportMaxDays, 1000)
})

check('MUTANT: the Free maximum read from the Paid limits is red', () => {
  const mutated = planMutant(`dailyReportMaxDays: ${FREE_MAX},`, 'dailyReportMaxDays: PAID_LIMITS.dailyReportMaxDays,')
  assert.throws(() => table(real, 'free from paid', planTable(mutated)), /Free: the Free maximum comes from the plan table|the Free maximum comes from the plan table/)
})

check('the read-budget shapes sit exactly at the Free maximum and one day over it (a busier shop or a raised number turns them red)', () => {
  const { getShapes } = require('./read-budget/shapes.cjs')
  const { seedContext } = require('./read-budget/seed.cjs')
  const budgets = JSON.parse(fs.readFileSync(path.join(__dirname, 'read-budget', 'budgets.json'), 'utf8'))
  const spanOf = (id) => {
    const shape = getShapes(seedContext()).find((s) => s.id === id)
    assert.ok(shape, `${id} is a shape`)
    const query = new URLSearchParams(shape.url.split('?')[1])
    return Math.round((Date.parse(`${query.get('endDate')}T00:00:00Z`) - Date.parse(`${query.get('startDate')}T00:00:00Z`)) / 86400e3) + 1
  }
  assert.equal(spanOf('sales-daily-report-at-the-free-maximum'), FREE.dailyReportMaxDays, 'the shape spans exactly the Free maximum')
  assert.equal(spanOf('sales-daily-report-one-day-over-the-free-maximum'), FREE.dailyReportMaxDays + 1, 'the refusal shape spans one day more')
  const at = budgets.shapes.find((s) => s.id === 'sales-daily-report-at-the-free-maximum')
  const over = budgets.shapes.find((s) => s.id === 'sales-daily-report-one-day-over-the-free-maximum')
  assert.equal(at.status, 200, 'the maximum answers 200')
  assert.equal(over.status, 400, 'one day over answers 400')
  assert.ok(Math.max(at.rows_max, at.rows_max_analyze) <= 90_000 && at.cold_calls_max <= 45, `the maximum is pinned within 90,000 rows and 45 calls: ${at.rows_max}/${at.rows_max_analyze} rows, ${at.cold_calls_max} calls`)
})

check('MUTANT: the default span not read from the plan is red', () => {
  const fixed = mutate('fixed default', 'limits.dailyReportDefaultDays', '7')
  assert.throws(() => table(fixed, 'fixed default'), /undated/)
})

console.log(`${passed} daily-report range checks passed`)
