// Inventory list columns (owner, 3 Dec 2026: sales figures are not shown and not requested by default;
// the user adds them as columns, and the list asks the Worker for them only while one is shown).
// Run: node tests/inventoryTableColumns.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { transformSync } from 'esbuild'
import {
  INVENTORY_COLUMNS,
  inventoryChooserColumns,
  inventoryColumnsFor,
  inventoryColumnsStorageKey,
  inventoryColumnsSurfaceKey,
  nextSalesFiguresState,
  salesFiguresWanted,
  visibleInventoryColumns,
} from '../src/components/inventory/config/inventoryTableColumns.ts'
import { buildInventoryProductsSearchParams } from '../src/components/inventory/inventoryProductsQuery.ts'
import { defaultVisibleColumns } from '../src/components/shared/columnPreferences.ts'
import { useColumnPreferences } from '../src/components/shared/useColumnPreferences.ts'
import { buildQueryString } from '../src/api/query.ts'

const require = createRequire(import.meta.url)
const SALES = ['netSold', 'revenue', 'cogs', 'profit', 'storeDiscount', 'membershipDiscount']
const COST_TYPE = ['cost', 'stockValue', 'cogs', 'profit']
const withCost = inventoryColumnsFor({ canViewCosts: true })
const withoutCost = inventoryColumnsFor({ canViewCosts: false })
const range = { startDate: '2026-12-01', endDate: '2026-12-02', startTime: '', endTime: '' }
const base = { branchFilter: 'all', query: '', searchMode: 'AND', page: 1, pageSize: 20, range }

let failed = 0
function run(name: string, fn: () => void): void {
  try { fn(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

run('the six sales-figure columns are all hidden by default, for every role', () => {
  assert.deepEqual(INVENTORY_COLUMNS.filter((column) => column.salesFigure).map((column) => column.key), SALES)
  for (const columns of [withCost, withoutCost]) {
    const shown = defaultVisibleColumns(columns)
    for (const key of SALES) assert.ok(!shown.has(key), `${key} must not be shown by default`)
    assert.equal(salesFiguresWanted(visibleInventoryColumns(columns, (key) => shown.has(key))), false)
  }
  for (const key of ['barcode', 'quantity', 'branches', 'price']) assert.ok(defaultVisibleColumns(withoutCost).has(key), `${key} stays on by default`)
})

run('a user without the cost grant is offered no cost-type column, in the list or the chooser', () => {
  const keys = withoutCost.map((column) => column.key as string)
  for (const key of COST_TYPE) assert.ok(!keys.includes(key), `${key} must not exist without the grant`)
  const chooser = inventoryChooserColumns(withoutCost, (key) => key).map((column) => column.key)
  for (const key of COST_TYPE) assert.ok(!chooser.includes(key), `${key} must not be offered`)
  for (const key of COST_TYPE) assert.ok(withCost.some((column) => column.key === key), `${key} exists with the grant`)
  const saved = new Set(['barcode', 'cogs', 'profit'])
  assert.deepEqual(visibleInventoryColumns(withoutCost, (key) => saved.has(key)).map((column) => column.key), ['barcode'], 'a saved cost key is dropped')
})

run('the Product entry of the chooser is required; every data column can be switched', () => {
  const chooser = inventoryChooserColumns(withCost, (key) => key)
  assert.equal(chooser[0].key, 'product')
  assert.equal(chooser[0].required, true)
  assert.ok(chooser.slice(1).every((column) => !column.required))
})

run('the request carries salesFigures=1 if and only if a sales-figure column is shown', () => {
  for (const column of withCost) {
    const wanted = salesFiguresWanted(visibleInventoryColumns(withCost, (key) => key === column.key))
    assert.equal(wanted, SALES.includes(column.key), `${column.key}: wanted`)
    const wire = new URLSearchParams(buildQueryString(buildInventoryProductsSearchParams({ ...base, salesFigures: wanted })))
    assert.equal(wire.get('salesFigures'), wanted ? '1' : null, `${column.key}: wire`)
  }
  const off = buildInventoryProductsSearchParams({ ...base, salesFigures: false }) as Record<string, unknown>
  assert.ok(!('salesFigures' in off) && !('startDate' in off) && !('endDate' in off), 'no figures: no parameter and no date window')
  const on = buildInventoryProductsSearchParams({ ...base, salesFigures: true }) as Record<string, unknown>
  assert.equal(on.salesFigures, 1)
  assert.equal(on.startDate, '2026-12-01')
})

run('switching the first figure on re-reads, the last one off does not, another scope change starts over', () => {
  let state = { base: 'a', on: false }
  state = nextSalesFiguresState(state, 'a', true)
  assert.equal(state.on, true)
  const afterOff = nextSalesFiguresState(state, 'a', false)
  assert.equal(afterOff, state, 'last column off keeps the page already read (same state, no re-read)')
  assert.equal(nextSalesFiguresState(afterOff, 'b', false).on, false, 'a new page starts without figures')
  assert.equal(nextSalesFiguresState(afterOff, 'b', true).on, true)
})

const storage = new Map<string, string>()
;(globalThis as any).localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value) } }
function probe(userId: unknown) {
  let api!: ReturnType<typeof useColumnPreferences>
  const Probe = () => { api = useColumnPreferences(inventoryColumnsSurfaceKey(userId), withCost); return null }
  renderToStaticMarkup(React.createElement(Probe))
  return api
}

run('the stored choice is per user, and Reset returns to the default set', () => {
  assert.notEqual(inventoryColumnsSurfaceKey(1), inventoryColumnsSurfaceKey(2))
  assert.notEqual(inventoryColumnsSurfaceKey(1), inventoryColumnsSurfaceKey(undefined))
  storage.set(inventoryColumnsStorageKey(1), JSON.stringify(['barcode', 'netSold']))
  assert.deepEqual([...probe(1).visible].sort(), ['barcode', 'netSold'])
  assert.deepEqual([...probe(2).visible].sort(), [...defaultVisibleColumns(withCost)].sort(), 'another user starts from the default')
  const mine = probe(1)
  const reset = mine.reset()
  assert.deepEqual([...reset].sort(), [...defaultVisibleColumns(withCost)].sort())
  assert.deepEqual(JSON.parse(storage.get(inventoryColumnsStorageKey(1)) as string).sort(), [...defaultVisibleColumns(withCost)].sort())
  assert.equal(salesFiguresWanted(visibleInventoryColumns(withCost, (key) => reset.has(key))), false)
})

const source = fs.readFileSync(new URL('../src/components/inventory/InventoryProductsSurface.tsx', import.meta.url), 'utf8')
const loaded = { exports: {} as Record<string, any> }
new Function('require', 'module', 'exports', transformSync(source, { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code)((id: string) => {
  if (id === 'react' || id === 'react/jsx-runtime') return require(id)
  if (id.endsWith('AppContextCore.tsx')) return { useApp: () => ({ user: { id: 1, role_code: 'admin', role_permissions: { all: true } }, can: () => true }) }
  if (id.endsWith('useTwinDismissalsLoader.ts')) return { useTwinDismissals: () => 0 }
  if (id.endsWith('unmergedTwinHint.ts')) return { unmergedTwinHint: () => '' }
  if (id.endsWith('StockQty.tsx')) return { default: ({ qty }: { qty: number }) => `Q${qty}`, __esModule: true }
  if (id.endsWith('PaginationControls.tsx')) return { default: () => null, TopPager: () => null, __esModule: true }
  if (id.endsWith('inventoryTableColumns.ts')) return require('../src/components/inventory/config/inventoryTableColumns.ts')
  for (const utility of ['productGrouping', 'costDisplay', 'acquisitionCostAccess']) if (id.includes(utility)) return require(`../src/utils/${utility}.ts`)
  return { default: () => null, __esModule: true }
}, loaded, loaded.exports)
const Surface = loaded.exports.default

function render(items: Array<Record<string, unknown>>, columns: typeof withCost): string {
  return renderToStaticMarkup(React.createElement(Surface, {
    items, total: items.length, page: 1, pageSize: 20, loading: false, error: null, branchFilter: 'all', columns,
    onPageChange() {}, onPageSizeChange() {}, onOpenDetail() {}, onOpenInCatalogue() {},
    fmtUSD: (value: number) => `USD[${value}]`, fmtKHR: (value: number) => `KHR[${value}]`,
    serverStats: null, statsLoading: false, t: () => undefined, columnChooser: React.createElement('i', { id: 'chooser' }),
  }))
}
const row = { id: 7, name: 'Synthetic serum', barcode: 'B1', display_quantity: 4, stock_value_usd: 8, stock_value_khr: 0, selling_price_usd: 5, cost_price_usd: 2, branch_stock: [] }
const cells = (html: string) => (html.split('</thead>')[1] || '').split('</table>')[0]

run('an absent figure renders as the empty mark, never as a number', () => {
  const html = render([row], visibleInventoryColumns(withCost, (key) => SALES.includes(key)))
  const body = cells(html)
  assert.equal((body.match(/<td/g) || []).length, 1 + SALES.length, 'product cell plus one per shown column')
  assert.equal((body.match(/—/g) || []).length >= SALES.length, true, 'each absent figure shows the empty mark')
  assert.ok(!/USD\[0\]|KHR\[0\]|>0</.test(body), 'no figure was invented as 0')
})

run('a figure the row carries is drawn, and an explicit zero stays a zero', () => {
  const body = cells(render([{ ...row, qty_sold: 3, revenue_usd: 12, revenue_khr: 0, cogs_usd: 0, profit_usd: 1, store_discount_usd: 2, membership_discount_usd: 0 }], visibleInventoryColumns(withCost, (key) => SALES.includes(key))))
  assert.ok(body.includes('>3<') && body.includes('USD[12]') && body.includes('USD[1]') && body.includes('USD[2]'))
  assert.ok(body.includes('USD[0]'), 'the server zero is kept')
})

run('the table draws exactly the chosen columns, with no hard-coded count', () => {
  const some = visibleInventoryColumns(withoutCost, (key) => key === 'price' || key === 'barcode')
  const html = render([row], some)
  assert.equal((cells(html).match(/<td/g) || []).length, 3)
  assert.equal(((html.split('</thead>')[0]).match(/<th[ >]/g) || []).length, 3)
  assert.ok(html.includes('id="chooser"'), 'the Columns button is on the list')
  assert.ok(!/columnCount = 11/.test(source))
})

if (failed) process.exit(1)
