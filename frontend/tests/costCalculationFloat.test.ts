// P10-6: the cost-calculation float's own formatting and exclusion-labelling
// rules -- catalog arithmetic is pinned server-side by
// cloudflare/scripts/test-product-cost-breakdown-pure.cjs, independently of
// product-merge policy. This file pins the READING the float builds from a
// server payload (including duplicate, zero and widely separated costs),
// and that every clickable cost price display site actually opens
// the float rather than a bespoke one-off.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import {
  formatCostFormula,
  costExclusionLabelKey,
  costRowPrimaryText,
  costRowMeta,
  normalizeCostBreakdown,
} from '../src/utils/costBreakdownFormat.ts'
import * as costBreakdownFormat from '../src/utils/costBreakdownFormat.ts'
import * as acquisitionCostAccess from '../src/utils/acquisitionCostAccess.ts'
import * as permissions from '../src/utils/permissions.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const srcRoot = path.join(here, '..', 'src')

let failed = 0
type TestCallback = () => void | Promise<void>
async function runTest(name: string, fn: TestCallback): Promise<void> {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error: unknown) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

// ---------------------------------------------------------------------------
// formatCostFormula -- the owner's own worked example, verbatim.
// ---------------------------------------------------------------------------
await runTest('formatCostFormula renders the owner\'s own example: (3.00 + 5.00) / 2 = 4.00', () => {
  assert.equal(formatCostFormula([3, 5], 4), '(3.00 + 5.00) / 2 = 4.00')
})

await runTest('formatCostFormula handles a single distinct cost', () => {
  assert.equal(formatCostFormula([50.7], 50.7), '(50.70) / 1 = 50.70')
})

await runTest('formatCostFormula is empty when there is nothing to divide', () => {
  assert.equal(formatCostFormula([], 0), '')
})

await runTest('formatCostFormula reads the catalog mean even for widely separated costs', () => {
  assert.equal(formatCostFormula([2, 200], 101), '(2.00 + 200.00) / 2 = 101.00')
})

await runTest('cost formulas preserve four decimal places and keep exact cents familiar', () => {
  for (const [cost, text] of [[5.1234, '5.1234'], [5.123, '5.123'], [5.12, '5.12'], [5, '5.00'], [0, '0.00']] as const) {
    assert.equal(formatCostFormula([cost], cost), `(${text}) / 1 = ${text}`)
    assert.equal(costBreakdownFormat.formatWeightedCostFormula([{ cost_usd: cost, quantity: 3 }], 3, cost), `(3 × ${text}) / 3 = ${text}`)
  }
  assert.equal(formatCostFormula([1.2345, 5.1234], 3.179), '(1.2345 + 5.1234) / 2 = 3.179')
  assert.equal(formatCostFormula([5], null), '')
  assert.equal(costBreakdownFormat.formatWeightedCostFormula([{ cost_usd: 5.1234, quantity: 0 }], 0, 5.1234), '')
})

// ---------------------------------------------------------------------------
// Exclusion labelling -- every reason the breakdown can report gets its own
// i18n key, and an included input (excluded: null) gets none.
// ---------------------------------------------------------------------------
await runTest('costExclusionLabelKey maps every reason to its own key', () => {
  assert.equal(costExclusionLabelKey('zero'), 'cost_breakdown_excluded_zero')
  assert.equal(costExclusionLabelKey('duplicate'), 'cost_breakdown_excluded_duplicate')
  assert.equal(costExclusionLabelKey('inactive'), 'cost_breakdown_excluded_inactive')
  assert.equal(costExclusionLabelKey('superseded'), 'cost_breakdown_excluded_superseded')
  assert.equal(costExclusionLabelKey('overridden'), 'cost_breakdown_excluded_overridden')
  assert.equal(costExclusionLabelKey(null), null)
})

// ---------------------------------------------------------------------------
// P10-11 -- row reading: lot rows show their lot code + received date +
// branch on one compact line; a payload with only the legacy `label` still
// reads as something concrete.
// ---------------------------------------------------------------------------
await runTest('costRowPrimaryText prefers the lot code over the legacy label', () => {
  const input = { source: 'lot' as const, label: '1 · Shop', lot_code: 'L-0904', batch_number: 1, received_at: '2026-09-04', branch_name: 'Shop', user_name: null, recorded_at: null, cost_usd: 3, cost_khr: null, excluded: null, weight_quantity: 0, share: null, fallback: false }
  assert.equal(costRowPrimaryText(input, '04/09/2026'), 'L-0904')
})

await runTest('costRowPrimaryText falls back to the formatted received date, then the batch number, then the legacy label', () => {
  const noLot = { source: 'lot' as const, label: '1 · Shop', lot_code: null, batch_number: 1, received_at: '2026-09-04', branch_name: 'Shop', user_name: null, recorded_at: null, cost_usd: 3, cost_khr: null, excluded: null, weight_quantity: 0, share: null, fallback: false }
  assert.equal(costRowPrimaryText(noLot, '04/09/2026'), '04/09/2026')
  const noDate = { ...noLot, received_at: null }
  assert.equal(costRowPrimaryText(noDate, null), '#1')
  const olderPayload = { source: 'lot' as const, label: '1 · Shop', lot_code: null, batch_number: null, received_at: null, branch_name: null, user_name: null, recorded_at: null, cost_usd: 3, cost_khr: null, excluded: null, weight_quantity: 0, share: null, fallback: false }
  assert.equal(costRowPrimaryText(olderPayload, null), '1 · Shop')
})

await runTest('costRowMeta shows branch for a lot row, drops the date it already used as the primary text', () => {
  const withLotCode = { source: 'lot' as const, label: '1 · Shop', lot_code: 'L-0904', batch_number: 1, received_at: '2026-09-04', branch_name: 'Shop', user_name: null, recorded_at: null, cost_usd: 3, cost_khr: null, excluded: null, weight_quantity: 0, share: null, fallback: false }
  assert.equal(costRowMeta(withLotCode, '04/09/2026'), '04/09/2026 · Shop')
  const noLotCode = { ...withLotCode, lot_code: null }
  assert.equal(costRowMeta(noLotCode, '04/09/2026'), 'Shop')
})

await runTest('costRowMeta shows date + username for a manual row', () => {
  const manual = { source: 'manual' as const, label: 'Manual', lot_code: null, batch_number: null, received_at: null, branch_name: null, user_name: 'sokha', recorded_at: '2026-09-16', cost_usd: 4.5, cost_khr: null, excluded: null, weight_quantity: 0, share: null, fallback: false }
  assert.equal(costRowMeta(manual, '16/09/2026'), '16/09/2026 · sokha')
})

// ---------------------------------------------------------------------------
// normalizeCostBreakdown -- a discriminating fixture: a duplicate, a zero,
// and positive costs all present in one payload shape.
// ---------------------------------------------------------------------------
await runTest('normalizeCostBreakdown reads a real server payload end to end', () => {
  const payload = {
    product_id: 42,
    inputs: [
      { source: 'lot', label: 'B1', cost_usd: 3, cost_khr: null, excluded: null },
      { source: 'lot', label: 'B2', cost_usd: 5, cost_khr: null, excluded: null },
      { source: 'lot', label: 'B3', cost_usd: 5, cost_khr: null, excluded: 'duplicate' },
      { source: 'lot', label: 'B4', cost_usd: 0, cost_khr: null, excluded: 'zero' },
    ],
    distinct_usd: [3, 5],
    distinct_khr: [],
    mean_usd: 4,
    mean_khr: 0,
    outlier_guard: { fired: false, kept: null },
    result_usd: 4,
    result_khr: 16000,
  }
  const normalized = normalizeCostBreakdown(payload)
  assert.ok(normalized)
  assert.equal(normalized!.inputs.length, 4)
  assert.equal(normalized!.inputs[2].excluded, 'duplicate')
  assert.equal(normalized!.inputs[3].excluded, 'zero')
  assert.equal(formatCostFormula(normalized!.distinct_usd, normalized!.mean_usd), '(3.00 + 5.00) / 2 = 4.00')
  assert.equal(normalized!.result_khr, 16000)
})

// P10-11 -- the full contract: two lots (one overridden), two manual
// entries (one superseded) and an older-payload row that only carries
// `label`. A manual override REPLACES the cost going forward (owner
// correction, 2026-09-17): a lot received before the latest override stops
// counting ('overridden'), distinct from an earlier manual entry a later
// one replaced ('superseded').
await runTest('normalizeCostBreakdown reads two lots (one overridden), two manual entries and an older label-only row', () => {
  const payload = {
    product_id: 7,
    inputs: [
      { source: 'lot', label: '1 · Shop', lot_code: 'L-0904', batch_number: 1, received_at: '2026-09-04', branch_name: 'Shop', cost_usd: 3, cost_khr: null, excluded: 'overridden' },
      { source: 'lot', label: '2 · Warehouse', lot_code: 'L-0910', batch_number: 2, received_at: '2026-09-10', branch_name: 'Warehouse', cost_usd: 5, cost_khr: null, excluded: 'overridden' },
      { source: 'manual', label: 'Manual', user_name: 'dara', recorded_at: '2026-09-12', cost_usd: 3.5, cost_khr: null, excluded: 'superseded' },
      { source: 'manual', label: 'Manual', user_name: 'dara', recorded_at: '2026-09-16', cost_usd: 4.5, cost_khr: null, excluded: null },
      // Older payload shape: only the legacy sequence · branch label, no new fields.
      { source: 'lot', label: '3 · Shop', cost_usd: 6, cost_khr: null, excluded: null },
    ],
    distinct_usd: [4.5, 6],
    distinct_khr: [],
    mean_usd: 5.25,
    mean_khr: 0,
    outlier_guard: { fired: false, kept: null },
    result_usd: 5.25,
    result_khr: 0,
  }
  const normalized = normalizeCostBreakdown(payload)
  assert.ok(normalized)
  assert.equal(normalized!.inputs.length, 5)
  assert.equal(normalized!.inputs[0].lot_code, 'L-0904')
  assert.equal(normalized!.inputs[0].excluded, 'overridden')
  assert.equal(normalized!.inputs[1].excluded, 'overridden')
  assert.equal(costExclusionLabelKey(normalized!.inputs[1].excluded), 'cost_breakdown_excluded_overridden')
  assert.equal(normalized!.inputs[2].source, 'manual')
  assert.equal(normalized!.inputs[2].excluded, 'superseded')
  assert.equal(normalized!.inputs[3].excluded, null)
  assert.equal(normalized!.inputs[4].lot_code, null)
  assert.equal(costRowPrimaryText(normalized!.inputs[4], null), '3 · Shop')
})

await runTest('normalizeCostBreakdown returns null for a malformed/empty payload', () => {
  assert.equal(normalizeCostBreakdown(null), null)
  assert.equal(normalizeCostBreakdown(undefined), null)
  assert.equal(normalizeCostBreakdown('nope'), null)
})

// Render the actual float with loaded server state. Neither the component nor
// its formatting helpers may calculate a merge-policy replacement locally.
const require = createRequire(import.meta.url)
function renderBreakdown(payload: unknown, canViewCosts = true): string {
  const source = fs.readFileSync(path.join(srcRoot, 'components/shared/CostCalculationFloat.tsx'), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const module = { exports: {} as any }
  const user = canViewCosts ? { role_code: 'admin' } : { role_code: 'employee' }
  const states = [{ breakdown: normalizeCostBreakdown(payload), productId: 42, user }, '', false, false, false]
  let stateIndex = 0
  const mockedRequire = (id: string): any => {
    if (id === 'react') return { ...React, useState: () => [states[stateIndex++], () => {}], useEffect: () => {}, useRef: () => ({ current: true }) }
    if (id === 'react/jsx-runtime') return require(id)
    if (id.endsWith('/Sentences.tsx')) return { __esModule: true, default: ({ text }: { text?: unknown }) => text ?? null }
    if (id.includes('AppContext')) return { useApp: () => ({ user }) }
    if (id.includes('acquisitionCostAccess')) return acquisitionCostAccess
    if (id.includes('permissions')) return permissions
    if (id.includes('productWriteTransport')) return { confirmProductCostReview: () => { throw new Error('render must not write') } }
    if (id.includes('requestIds')) return { createClientRequestId: () => { throw new Error('render must not create request') } }
    if (id.includes('actorReadScope')) return { captureActorReadScope: () => { throw new Error('render must not capture') }, assertActorReadScope: () => { throw new Error('render must not assert') } }
    if (id.includes('costBreakdownFormat')) return costBreakdownFormat
    if (id.includes('formatters')) return { fmtDate: (value: string) => value }
    if (id.includes('productReadTransport')) return { getProductCostBreakdown: () => { throw new Error('render must not fetch') } }
    if (id.includes('Modal')) return { default: ({ children }: { children: React.ReactNode }) => React.createElement('section', null, children) }
    throw new Error(`Unexpected dependency: ${id}`)
  }
  new Function('require', 'module', 'exports', code)(mockedRequire, module, module.exports)
  return renderToStaticMarkup(React.createElement(module.exports.default, {
    productId: 42, onClose: () => {}, t: (_key: string, fallback: string) => fallback,
    fmtUSD: (value: number) => `$${value.toFixed(2)}`, fmtKHR: (value: number) => `${value} KHR`,
  }))
}

await runTest('actual cost float keeps four-decimal weighted and legacy formula values', () => {
  const payload = {
    product_id: 42,
    inputs: [{ source: 'lot', label: 'Precise receipt', cost_usd: 5.1234, weight_quantity: 3 }],
    distinct_usd: [5.1234], mean_usd: 5.1234, result_usd: 5.1234,
  }
  const legacy = renderBreakdown(payload)
  assert.ok(legacy.includes('(5.1234) / 1 = 5.1234'))
  const weighted = { ...payload, weighted_terms: [{ cost_usd: 5.1234, quantity: 3 }], weighted_quantity: 3 }
  assert.ok(renderBreakdown(weighted).includes('(3 × 5.1234) / 3 = 5.1234'))
  assert.equal(renderBreakdown(weighted, false), '')
})

await runTest('manual cost history preserves exact previous values and renders compact old-to-new without inventing zero', () => {
  const payload = {
    product_id: 42,
    inputs: [
      { source: 'manual', label: 'Manual', previous_cost_usd: 1.2345, cost_usd: 2.3456, recorded_at: '2026-09-20', user_name: 'Dara' },
      { source: 'manual', label: 'Manual', previous_cost_usd: 0, cost_usd: 3 },
      { source: 'manual', label: 'Manual', previous_cost_usd: null, cost_usd: 4 },
      { source: 'manual', label: 'Legacy', cost_usd: 5 },
      { source: 'lot', label: 'Receipt', previous_cost_usd: 999, cost_usd: 6 },
    ],
  }
  const normalized = normalizeCostBreakdown(payload)!
  assert.equal(normalized.inputs[0].previous_cost_usd, 1.2345, 'normalization never rounds stored precision')
  assert.equal(normalized.inputs[0].cost_usd, 2.3456)
  assert.equal(normalized.inputs[1].previous_cost_usd, 0, 'real historical zero remains zero')
  assert.equal(normalized.inputs[2].previous_cost_usd, null)
  assert.equal(normalized.inputs[3].previous_cost_usd, null, 'legacy absence means unknown')
  for (const bad of ['', '0', false, NaN, Infinity]) {
    assert.equal(normalizeCostBreakdown({ inputs: [{ source: 'manual', previous_cost_usd: bad }] })!.inputs[0].previous_cost_usd, null, 'invalid history never becomes fake zero')
  }
  const html = renderBreakdown(payload)
  for (const text of ['$1.23 → $2.35', '$0.00 → $3.00', '— → $4.00', '— → $5.00', '2026-09-20', 'Dara']) assert.ok(html.includes(text), text)
  assert.doesNotMatch(html, /\$999\.00 →/, 'receipt rows do not acquire manual history formatting')
  assert.match(html, />\$6\.00</, 'normal receipt cost remains unchanged')
  assert.match(html, /min-w-0 max-w-\[65%\]/, 'manual amount column can shrink within a narrow row')
  assert.match(html, /title="\$1\.23 → \$2\.35"/, 'full cost transition remains available when truncated')
  assert.equal(renderBreakdown(payload, false), '', 'cost view denial suppresses both historical and current cost')
})

await runTest('catalog float renders distinct-positive means and never the legacy highest-cost warning', () => {
  for (const fixture of [
    { costs: [3, 5, 7, 5, 0], distinct: [3, 5, 7], mean: 5, formula: '(3.00 + 5.00 + 7.00) / 3 = 5.00' },
    { costs: [2, 200], distinct: [2, 200], mean: 101, formula: '(2.00 + 200.00) / 2 = 101.00' },
  ]) {
    const payload = {
      product_id: 42,
      inputs: fixture.costs.map((cost, index) => ({ source: 'lot', label: `Lot ${index}`, cost_usd: cost, excluded: cost === 0 ? 'zero' : fixture.costs.indexOf(cost) < index ? 'duplicate' : null })),
      distinct_usd: fixture.distinct, mean_usd: fixture.mean, result_usd: fixture.mean,
      // Older metadata remains parseable but cannot restore the old policy UI.
      outlier_guard: { fired: true, kept: 999 }, result_khr: 16000,
    }
    const normalized = normalizeCostBreakdown(payload)!
    assert.deepEqual(normalized.outlier_guard, payload.outlier_guard)
    const html = renderBreakdown(payload)
    assert.ok(html.includes(fixture.formula))
    assert.ok(html.includes(`>$${fixture.mean.toFixed(2)}<`))
    assert.ok(html.includes('16000 KHR'))
    assert.doesNotMatch(html, /highest recorded cost|more than double|999/)
    if (fixture.costs.includes(0)) {
      assert.ok(html.includes('cost_breakdown_excluded_zero'))
      assert.ok(html.includes('cost_breakdown_excluded_duplicate'))
    }
    assert.ok(renderBreakdown({ ...payload, result_usd: 17 }).includes('>$17.00<'), 'result remains server-authoritative, not locally recomputed')
  }
})

await runTest('U-cost: the float reads the quantity-weighted cost -- each on-hand row\'s quantity and share, sold-out rows greyed and not counted', () => {
  // The Worker's payload for the owner's example: 2 left at 12.00, 8 at 12.50,
  // plus a sold-out lot and an unrecorded (0) cost lot.
  const payload = {
    product_id: 42,
    inputs: [
      { source: 'lot', label: 'A', lot_code: 'L-A', cost_usd: 12, remaining_quantity: 2, weight_quantity: 2, share: 0.2, fallback: false, excluded: null },
      { source: 'lot', label: 'B', lot_code: 'L-B', cost_usd: 12.5, remaining_quantity: 8, weight_quantity: 8, share: 0.8, fallback: false, excluded: null },
      { source: 'lot', label: 'Z', lot_code: 'L-Z', cost_usd: 0, remaining_quantity: 4, weight_quantity: 0, share: null, fallback: false, excluded: 'zero' },
      { source: 'lot', label: 'S', lot_code: 'L-S', cost_usd: 11, remaining_quantity: 0, weight_quantity: 0, share: null, fallback: false, excluded: 'depleted' },
    ],
    weighted_terms: [{ cost_usd: 12, quantity: 2 }, { cost_usd: 12.5, quantity: 8 }],
    weighted_quantity: 10,
    distinct_usd: [12, 12.5], mean_usd: 12.4, result_usd: 12.4,
  }
  const normalized = normalizeCostBreakdown(payload)!
  assert.deepEqual(normalized.inputs.map((row) => [row.weight_quantity, row.share]), [[2, 0.2], [8, 0.8], [0, null], [0, null]])
  assert.equal(costBreakdownFormat.formatBreakdownFormula(normalized), '(2 × 12.00 + 8 × 12.50) / 10 = 12.40')
  assert.notEqual(costBreakdownFormat.formatBreakdownFormula(normalized), formatCostFormula([12, 12.5], 12.25), 'not the unweighted reading')
  const html = renderBreakdown(payload)
  assert.ok(html.includes('(2 × 12.00 + 8 × 12.50) / 10 = 12.40'), 'the weighted formula')
  assert.ok(html.includes('2 on hand · 20%') && html.includes('8 on hand · 80%'), 'each counted row shows its quantity and share')
  assert.ok(html.includes('>$12.40<'), 'the result')
  const soldOut = html.slice(html.indexOf('L-S'))
  assert.ok(soldOut.includes('cost_breakdown_excluded_depleted'), 'the sold-out row says it is not counted')
  const soldOutRow = html.slice(html.lastIndexOf('<li', html.indexOf('L-S')), html.indexOf('</li>', html.indexOf('L-S')))
  assert.match(soldOutRow, /opacity-50/, 'the sold-out row is greyed')
  assert.doesNotMatch(soldOutRow, /on hand/, 'the sold-out row carries no weight')

  // Nothing on hand: the newest received lot stands in and says so.
  const fallbackHtml = renderBreakdown({
    product_id: 42,
    inputs: [{ source: 'lot', label: 'N', lot_code: 'L-N', cost_usd: 13, remaining_quantity: 0, weight_quantity: 0, share: null, fallback: true, excluded: null }],
    weighted_terms: [], weighted_quantity: 0, distinct_usd: [13], mean_usd: 13, result_usd: 13,
  })
  assert.ok(fallbackHtml.includes('Nothing on hand - newest received cost'))
  assert.ok(fallbackHtml.includes('>$13.00<'))

  // An older Worker's payload (no weighted terms) still reads its own formula.
  assert.equal(costBreakdownFormat.formatBreakdownFormula(normalizeCostBreakdown({ inputs: [], distinct_usd: [3, 5], mean_usd: 4, result_usd: 4 })!), '(3.00 + 5.00) / 2 = 4.00')
  assert.equal(costBreakdownFormat.formatCostShare(1 / 3), '33.3%')
  assert.equal(costBreakdownFormat.formatCostShare(0), '')
})

// ---------------------------------------------------------------------------
// Source pin: every display site the lane task names actually opens
// CostCalculationFloat, not a bespoke read-only tile of its own.
// ---------------------------------------------------------------------------
const DISPLAY_SITES: Array<{ file: string; mustContain: string[] }> = [
  { file: 'components/inventory/InventoryProductsSurface.tsx', mustContain: ['CostCalculationFloat', 'setCostFloatProduct'] },
  // Owner, 25 Sep 2026: "clicking cost must open the cost details directly" (Products list, both row shapes).
  { file: 'components/products/Products.tsx', mustContain: ['CostCalculationFloat', 'setCostFloatProduct', 'openCostFloat(p)'] },
  { file: 'components/inventory/ProductDetailModal.tsx', mustContain: ['CostCalculationFloat', 'setCostFloatOpen'] },
  { file: 'components/products/surfaces/ProductDetailModal.tsx', mustContain: ['CostCalculationFloat', 'setCostFloatOpen'] },
  { file: 'components/products/StockInSessionsSection.tsx', mustContain: ['CostCalculationFloat', 'setCostFloatOpen'] },
  // The adjust half of InventoryStockModals (its current-cost tile) was retired
  // into the Stock Session by UI-STOCK-3; the transfer half shows no cost.
  { file: 'components/pos/ProductDetailSheet.tsx', mustContain: ['CostCalculationFloat', 'setCostFloatTarget'] },
]

await runTest('every named cost-price display site imports and opens CostCalculationFloat', () => {
  for (const site of DISPLAY_SITES) {
    const source = fs.readFileSync(path.join(srcRoot, site.file), 'utf8')
    for (const needle of site.mustContain) {
      assert.ok(source.includes(needle), `${site.file} must reference "${needle}" -- update this test if the site's own wiring changed intentionally`)
    }
  }
})

await runTest('the float opens from first paint -- no minimized stub, it fetches on mount', () => {
  const source = fs.readFileSync(path.join(srcRoot, 'components/shared/CostCalculationFloat.tsx'), 'utf8')
  assert.ok(source.includes('useEffect'), 'must fetch on mount, not on some later trigger')
  assert.ok(source.includes('getProductCostBreakdown'), 'must go through the one shared transport')
  assert.ok(!source.includes('minimized'), 'no minimized stub -- real content from first paint')
})

await runTest('both language packs carry every cost_breakdown_* key', () => {
  const en = JSON.parse(fs.readFileSync(path.join(srcRoot, 'lang/en.json'), 'utf8')) as Record<string, string>
  const km = JSON.parse(fs.readFileSync(path.join(srcRoot, 'lang/km.json'), 'utf8')) as Record<string, string>
  const keys = Object.keys(en).filter((key) => key.startsWith('cost_breakdown_'))
  assert.ok(keys.length >= 10, 'expected the full cost-breakdown key set')
  for (const key of keys) {
    assert.ok(km[key] && km[key] !== en[key], `km.json must carry a real Khmer translation for ${key}, not the English placeholder`)
  }
})

await runTest('confirmation accepts only server-issued known USD and retains zero/raw precision', () => {
  for (const usd of [0, 7.123456789012345]) {
    const payload = { product_id: 42, result_usd: usd, result_khr: 0, cost_needs_review: true, costConfirmation: { version: 1, reviewed_digest: 'a'.repeat(64), usd } }
    assert.equal(normalizeCostBreakdown(payload)?.costConfirmation?.usd, usd)
    assert.match(renderBreakdown(payload), /Confirm this known USD cost/)
    assert.match(renderBreakdown(payload), /0 KHR/)
    assert.doesNotMatch(renderBreakdown(payload, false), /Confirm this known USD cost|Cost needs review/)
  }
  for (const usd of [null, undefined, '', -1, Infinity, '0']) {
    const payload = { product_id: 42, cost_needs_review: true, costConfirmation: { version: 1, reviewed_digest: 'a'.repeat(64), usd } }
    assert.equal(normalizeCostBreakdown(payload)?.costConfirmation, undefined)
    assert.doesNotMatch(renderBreakdown(payload), /Confirm this known USD cost/)
  }
  assert.equal(normalizeCostBreakdown({ costConfirmation: { version: 1, reviewed_digest: 'not-a-quote', usd: 0 } })?.costConfirmation, undefined)
})

await runTest('lazy confirmation writer rejects actor/product/unmount changes and preserves retry identity', async () => {
  const source = fs.readFileSync(path.join(srcRoot, 'components/shared/CostCalculationFloat.tsx'), 'utf8')
  const ast = ts.createSourceFile('CostCalculationFloat.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let confirmSource = ''
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'confirm' && node.initializer) confirmSource = node.initializer.getText(ast)
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(confirmSource.includes("await import('../../api/productWriteTransport.ts')"))
  assert.doesNotMatch(source, /import \{ confirmProductCostReview \} from/)
  const body = ts.transpileModule(`const action = ${confirmSource.replace("import('../../api/productWriteTransport.ts')", 'loadWriter()')}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  for (const change of ['actor', 'product', 'unmount', 'retry'] as const) {
    let release!: (writer: unknown) => void
    const loaded = new Promise(resolve => { release = resolve })
    const submission = { scope: { current: true }, body: { client_request_id: 'original-confirmation', reviewed_digest: 'a'.repeat(64), value: 0 } }
    const ref: { current: unknown } = { current: submission }
    const alive = { current: true }
    const writes: unknown[] = []
    let attempts = 0
    let confirmed = false
    const names = ['confirmationRef', 'canConfirm', 'confirming', 'confirmed', 'setConfirming', 'setError', 'aliveRef', 'assertActorReadScope', 'loadWriter', 'productId', 'tr', 'setConfirmed']
    const action = new Function(...names, `${body}; return action`)(ref, true, false, false, () => {}, () => {}, alive, (scope: { current: boolean }) => { if (!scope.current) throw Error('actor changed') }, () => loaded, 42, (_key: string, fallback: string) => fallback, (value: boolean) => { confirmed = value })
    const pending = action()
    if (change === 'actor') submission.scope.current = false
    if (change === 'product') ref.current = { ...submission }
    if (change === 'unmount') alive.current = false
    release({ confirmProductCostReview: async (id: number, request: unknown) => { writes.push({ id, request }); if (change === 'retry' && ++attempts === 1) throw Error('lost acknowledgement'); return { success: true, cost_needs_review: false } } })
    await pending
    if (change === 'retry') {
      await action()
      assert.deepEqual(writes, [{ id: 42, request: submission.body }, { id: 42, request: submission.body }])
      assert.equal(confirmed, true)
    } else {
      assert.deepEqual(writes, [], `${change} while loading the writer cannot issue confirmation`)
      assert.equal(confirmed, false)
    }
  }
})

if (failed > 0) {
  process.exitCode = 1
}
