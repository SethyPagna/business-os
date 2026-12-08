// The daily allowance governor's pure part (lib/readBudget.ts): the zone thresholds, the UTC day, the estimate.
// Mutation hook: READ_BUDGET_SOURCE points the loader at another copy of lib/readBudget.ts.
// Run: node scripts/test-read-budget-zones-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const SRC = path.join(__dirname, '../src')
function load(rel, sourcePath) {
  const output = ts.transpileModule(fs.readFileSync(sourcePath || path.join(SRC, rel), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', output)(require, mod, mod.exports)
  return mod.exports
}

const budget = load('lib/readBudget.ts', process.env.READ_BUDGET_SOURCE)
const { PLAN_LIMITS_BY_TIER } = load('lib/planTier.ts')
const free = budget.governorLimitsOf(PLAN_LIMITS_BY_TIER.free)
const paid = budget.governorLimitsOf(PLAN_LIMITS_BY_TIER.paid)

const tests = []
function check(name, fn) { tests.push({ name, fn }) }

check('the thresholds and allowances come from the plan, owner 2 Nov: 70 / 85 / 95 of 5,000,000 read and 100,000 written', () => {
  assert.deepEqual({ ...free }, { amberPercent: 70, redPercent: 85, blackPercent: 95, rowsRead: 5_000_000, rowsWritten: 100_000 })
  assert.equal(paid.rowsRead, 833_000_000)
  assert.equal(paid.rowsWritten, 1_666_000)
})

for (const [label, limits, key, total] of [['Free reads', free, 'read', 5_000_000], ['Free writes', free, 'written', 100_000], ['Paid reads', paid, 'read', paid.rowsRead], ['Paid writes', paid, 'written', paid.rowsWritten]]) {
  check(`${label}: 69.9 green, 70 amber, 84.9 amber, 85 red, 94.9 red, 95 black, 100 black, over black`, () => {
    const zoneAt = (percent) => {
      const used = Math.round(total * percent * 10 / 1000)
      return budget.readGovernor(key === 'read' ? { read: used, written: 0 } : { read: 0, written: used }, limits)
    }
    assert.equal(zoneAt(0).zone, 'green')
    assert.equal(zoneAt(69.9).zone, 'green')
    assert.equal(zoneAt(70).zone, 'amber')
    assert.equal(zoneAt(84.9).zone, 'amber')
    assert.equal(zoneAt(85).zone, 'red')
    assert.equal(zoneAt(94.9).zone, 'red')
    assert.equal(zoneAt(95).zone, 'black')
    assert.equal(zoneAt(100).zone, 'black')
    assert.equal(zoneAt(100).exhausted, true)
    assert.equal(zoneAt(99.9).exhausted, false)
    assert.equal(zoneAt(130).zone, 'black')
    assert.equal(zoneAt(130).exhausted, true)
    assert.equal(zoneAt(70)[key === 'read' ? 'readZone' : 'writtenZone'], 'amber')
    assert.equal(zoneAt(70)[key === 'read' ? 'writtenZone' : 'readZone'], 'green')
  })
}

check('the worse of reads and writes wins, in both orders', () => {
  assert.equal(budget.readGovernor({ read: 3_500_000, written: 96_000 }, free).zone, 'black')
  assert.equal(budget.readGovernor({ read: 4_800_000, written: 71_000 }, free).zone, 'black')
  assert.equal(budget.readGovernor({ read: 4_300_000, written: 71_000 }, free).zone, 'red')
  assert.equal(budget.readGovernor({ read: 10, written: 86_000 }, free).zone, 'red')
  assert.equal(budget.worseZone('red', 'amber'), 'red')
  assert.equal(budget.worseZone('amber', 'red'), 'red')
  assert.equal(budget.worseZone('green', 'green'), 'green')
})

check('percentages are reported to one decimal and never NaN for empty, negative or garbage usage', () => {
  assert.equal(budget.readGovernor({ read: 2_500_000, written: 0 }, free).readPercent, 50)
  for (const bad of [-5, NaN, undefined, Infinity * 0]) {
    const reading = budget.readGovernor({ read: bad, written: bad }, free)
    assert.equal(reading.zone, 'green')
    assert.equal(reading.readPercent, 0)
  }
  assert.equal(budget.readGovernor({ read: 5, written: 5 }, { ...free, rowsRead: 0, rowsWritten: 0 }).zone, 'green')
})

check('the day is the UTC date: 23:59:59.999 is still today, 00:00:00.000 is tomorrow, whatever the local offset', () => {
  assert.equal(budget.governorDay(Date.parse('2026-12-01T23:59:59.999Z')), '2026-12-01')
  assert.equal(budget.governorDay(Date.parse('2026-12-02T00:00:00.000Z')), '2026-12-02')
  assert.equal(budget.governorDay(Date.parse('2026-12-01T17:00:00.000Z')), '2026-12-01', '00:00 Cambodia on the 2nd is still the 1st in UTC')
  assert.equal(budget.governorDay(new Date('2026-12-02T06:59:59+07:00')), '2026-12-01')
  assert.equal(budget.governorDay(new Date('2026-12-02T07:00:00+07:00')), '2026-12-02')
})

check('the estimate is the Worker count alone without an outside figure, and max(self, acct + delta) with one', () => {
  assert.equal(budget.estimateUsed(1000), 1000)
  assert.equal(budget.estimateUsed(1000, null), 1000)
  assert.equal(budget.estimateUsed(1000, { acctUsed: 0, selfAtPoll: 0 }), 1000)
  assert.equal(budget.estimateUsed(1000, { acctUsed: 5000, selfAtPoll: 800 }), 5200)
  assert.equal(budget.estimateUsed(1000, { acctUsed: 900, selfAtPoll: 800 }), 1100)
  assert.equal(budget.estimateUsed(1000, { acctUsed: 100, selfAtPoll: 1000 }), 1000)
  assert.equal(budget.estimateUsed(1000, { acctUsed: NaN, selfAtPoll: 5 }), 1000)
  assert.equal(budget.estimateUsed(NaN, { acctUsed: 70, selfAtPoll: 0 }), 70)
  assert.equal(budget.estimateUsed(-3), 0)
})

check('property: the estimate never falls below the Worker count and never below the poll figure plus what grew since', () => {
  let seed = 12345
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  for (let i = 0; i < 2000; i += 1) {
    const selfAtPoll = Math.floor(random() * 4_000_000)
    const self = selfAtPoll + Math.floor(random() * 500_000)
    const acctUsed = Math.floor(random() * 5_000_000) + 1
    const estimate = budget.estimateUsed(self, { acctUsed, selfAtPoll })
    assert.ok(estimate >= self)
    assert.ok(estimate >= acctUsed + (self - selfAtPoll))
  }
})

check('a poll figure from yesterday plus a count restarted at 0 today cannot raise today above its own count by more than the poll said', () => {
  const today = budget.estimateUsed(40, { acctUsed: 0, selfAtPoll: 0 })
  assert.equal(today, 40)
})

;(async () => {
  let passed = 0
  for (const { name, fn } of tests) {
    try { await fn(); passed += 1; console.log(`ok - ${name}`) } catch (error) { console.error(`FAIL - ${name}\n${error && error.stack || error}`); process.exitCode = 1 }
  }
  console.log(`${passed}/${tests.length} passed`)
})()
