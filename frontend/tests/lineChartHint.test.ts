// The hint of a point in the money graphs: the groups of the losses stand under their line, and the hint never climbs over what is above the graph.
// Run: node tests/lineChartHint.test.ts
import assert from 'node:assert/strict'
import { createHarness, propsOf, type MountedSurface } from './mountedComponentHarness.ts'

const harness = await createHarness()
const lines = [
  { key: 'revenue_usd', label: 'Revenue', color: '#2563eb' },
  { key: 'removal_loss_usd', label: 'Losses (stock removed)', color: '#dc2626', dash: '6 4', parts: [{ key: 'broken', label: 'Broken' }, { key: 'lost', label: 'Lost' }, { key: 'unsorted', label: 'Loss, not sorted' }] },
]
// The first point is the top of the graph, the second sits on its floor.
const data = [{ period: '2026-12-01', revenue_usd: 100, removal_loss_usd: 16.5, broken: 4.5, lost: 12, unsorted: 0 }, { period: '2026-12-02', revenue_usd: 0, removal_loss_usd: 0, broken: 0, lost: 0 }]

const pointAt = async (surface: MountedSurface, clientX: number) => {
  const svg = surface.find((node) => node.tagName.toLowerCase() === 'svg', 'the graph')
  const width = Number(String(propsOf(svg).viewBox).split(' ')[2])
  const currentTarget = { getBoundingClientRect: () => ({ left: 0, top: 0, width }), viewBox: { baseVal: { width } } }
  await surface.call(svg, 'onMouseMove', [{ currentTarget, clientX }])
  return surface.find((node) => node.getAttribute('data-chart-hint') !== null, 'the hint')
}

try {
  const surface = await harness.mount({ component: 'components/dashboard/charts/LineChart.tsx', props: { data, lines }, app: { t: (key: string) => key }, doubles: {} })
  const high = await pointAt(surface, 40)
  assert.equal(high.getAttribute('data-chart-hint'), 'below', 'no room above the highest point')
  assert.deepEqual(surface.findAll((node) => node.getAttribute('data-chart-hint-part') !== null).map((node) => node.textContent), ['Broken: $4.50', 'Lost: $12.00'], 'a group with nothing is not said')
  assert.match(String(high.textContent), /Losses \(stock removed\): \$16\.50/, 'the hint says the amount to the cent')
  const low = await pointAt(surface, 740)
  assert.equal(low.getAttribute('data-chart-hint'), 'above')
  await surface.unmount()
  console.log('PASS lineChartHint')
} finally {
  await harness.close()
}
