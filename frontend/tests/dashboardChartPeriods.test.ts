// The Dashboard's graph draws at most 180 points. A longer range used to skip every second or third day, so a loss or a big day could be missing from the picture.
// Now it is added up per week, and past 180 weeks per month: the points always add up to the range.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chartPeriods, CHART_POINT_LIMIT } from '../src/components/dashboard/chartPeriods.ts'

const DAY = 86_400_000
const day = (index: number) => new Date(Date.parse('2025-01-01T00:00:00Z') + index * DAY).toISOString().slice(0, 10)
let state = 3
const rnd = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
const rows = (count: number) => Array.from({ length: count }, (_, index) => ({
  period: day(index), date: day(index), count: Math.floor(rnd() * 9), revenue_usd: Math.round(rnd() * 1e6) / 1e4, profit_usd: -Math.round(rnd() * 1e5) / 1e4, margin_pct: 40, avg_order_usd: 7,
  removal_loss_usd: index === 101 ? 88 : 0, removal_loss_broken_usd: index === 101 ? 88 : 0,
}))
type Row = ReturnType<typeof rows>[number] & { period_label?: string }
const total = (list: Row[], key: keyof Row) => Math.round(list.reduce((sum, row) => sum + Number(row[key] ?? 0), 0) * 1e4) / 1e4
const KEYS = ['count', 'revenue_usd', 'profit_usd', 'removal_loss_usd', 'removal_loss_broken_usd'] as const

const short = rows(CHART_POINT_LIMIT)
assert.deepEqual(chartPeriods(short), short, 'up to 180 days every day is drawn as it is')
assert.deepEqual([chartPeriods(null), chartPeriods([])], [[], []])

for (const [count, shape] of [[181, /^\d{4}-\d{2}-\d{2}$/], [400, /^\d{4}-\d{2}-\d{2}$/], [1300, /^\d{4}-\d{2}$/]] as const) {
  const days = rows(count), drawn = chartPeriods(days) as Row[]
  assert.ok(drawn.length <= CHART_POINT_LIMIT && drawn.length > 5, `${count} days: ${drawn.length} points`)
  for (const key of KEYS) assert.equal(total(drawn, key), total(days, key), `${count} days: ${key} adds up`)
  assert.ok(drawn.every((row) => shape.test(row.period)), `${count} days: ${drawn[0].period}`)
  assert.deepEqual(drawn.map((row) => row.period), [...new Set(drawn.map((row) => row.period))].sort(), 'each period once, in order')
  assert.ok(drawn.every((row) => row.margin_pct === undefined && row.avg_order_usd === undefined), 'a margin or an average is not added up')
  assert.equal(drawn.filter((row) => row.removal_loss_usd === 88).length, 1, 'the one loss is in the picture')
}
// The way it was: on 400 days the loss of day 101 was not drawn.
const step = Math.ceil(400 / CHART_POINT_LIMIT)
assert.equal(rows(400).filter((row, index) => index % step === 0 && row.removal_loss_usd).length, 0)

const weeks = chartPeriods(rows(200)) as Row[]
assert.deepEqual([weeks[0].period, weeks[0].period_label, weeks[1].period], ['2024-12-30', '01/01/2025 – 05/01/2025', '2025-01-06'], 'a week begins on Monday and names only days of the range')
assert.equal(weeks[weeks.length - 1].period_label, '14/07/2025 – 19/07/2025')

for (const chart of ['LineChart', 'BarChart']) assert.match(readFileSync(new URL(`../src/components/dashboard/charts/${chart}.tsx`, import.meta.url), 'utf8'), /period_label \|\|/, `${chart} names the week`)
assert.match(readFileSync(new URL('../src/components/dashboard/Dashboard.tsx', import.meta.url), 'utf8'), /chartRenderData = useMemo\(\(\) => chartPeriods\(chartData\)/)
console.log('PASS dashboardChartPeriods')
