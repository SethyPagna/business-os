import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { createRequire } from 'node:module'
import { transformSync } from 'esbuild'
import { buildInventoryProductsSearchParams } from '../src/components/inventory/inventoryProductsQuery.ts'
import { INVENTORY_COLUMNS } from '../src/components/inventory/config/inventoryTableColumns.ts'

const inventory = fs.readFileSync(new URL('../src/components/inventory/Inventory.tsx', import.meta.url), 'utf8')
const surface = fs.readFileSync(new URL('../src/components/inventory/InventoryProductsSurface.tsx', import.meta.url), 'utf8')
const hub = fs.readFileSync(new URL('../src/components/branches/BranchesHubPage.tsx', import.meta.url), 'utf8')

test('Branches delegates product checks to Inventory while preserving the RFID stock host', () => {
  assert.doesNotMatch(hub, /hostSection="products"/)
  assert.match(hub, /navigateTo\('inventory', hubAnchor\('inventory', 'products'\)\)/)
  assert.match(hub, /hostSection="rfid"/)
  const app = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  assert.match(app, /inventory: asPageModule\(\(\) => import\('\.\/components\/inventory\/InventoryChecksPage\.tsx'\)\)/)
})

test('product search has an independent tracked lifecycle and branch-scoped query', () => {
  assert.match(inventory, /const productsRequestRef = useRef\(0\)/)
  assert.match(inventory, /beginTrackedRequest\(productsRequestRef\)/)
  assert.ok((inventory.match(/isTrackedRequestCurrent\(productsRequestRef, requestId\)/g) || []).length >= 3)
  // N10: the params object moved into the pure buildInventoryProductsSearchParams
  // helper (tested behaviourally below) so the date mapping is provable; the
  // call site now hands it branch/query/page/pageSize AND the shared range.
  assert.match(inventory, /searchInventoryProducts\(\{\s*\.\.\.buildInventoryProductsSearchParams\(\{[\s\S]{0,400}branchFilter,[\s\S]{0,300}query: deferredSearch,[\s\S]{0,200}page: productsPage,[\s\S]{0,120}pageSize: productsPageSize,[\s\S]{0,120}range: salesRange,[\s\S]{0,80}\}\),\s*\.\.\.rankedSearchOverride\(productSearchParamsKey\)/)
  assert.match(inventory, /\[branchFilter, deferredSearch, isActive, needsProductsData, productSearchParamsKey, productsPage, productsPageSize, productsScope, salesFigures, salesRange\.endDate, salesRange\.startDate, salesRange\.endTime, salesRange\.startTime, searchMode, tr\]/)
  assert.doesNotMatch(inventory, /settleLoaderMap\([\s\S]{0,700}searchInventoryProducts/)
})

// N10 discriminating test: the Worker's /api/inventory/products/search has
// always scoped Net sold / Revenue / COGS / Profit by startDate/endDate
// (cloudflare/src/routes/inventory.ts attachInventoryProductMetrics); the
// frontend never sent them, so those columns silently answered "all time".
// These cases fail on the old inline params object, which had no date keys at
// all, and on a both-or-nothing implementation that drops a half-open range.
test('the products search params carry the shared range verbatim and omit it when blank', () => {
  const base = { branchFilter: 'all', query: '', searchMode: 'and', page: 1, pageSize: 20, salesFigures: true }
  const blank = buildInventoryProductsSearchParams({ ...base, range: { startDate: '', endDate: '' } })
  assert.ok(!('startDate' in blank), 'a blank range must not send an empty startDate')
  assert.ok(!('endDate' in blank), 'a blank range must not send an empty endDate')
  assert.equal(blank.page, 1)
  assert.equal(blank.pageSize, 20)
  assert.ok(!('branchId' in blank), 'the all-branches filter is not a branch id')

  const scoped = buildInventoryProductsSearchParams({ ...base, branchFilter: '2', query: ' tea ', page: 3, range: { startDate: '2026-09-01', endDate: '2026-09-06' } })
  assert.equal(scoped.startDate, '2026-09-01')
  assert.equal(scoped.endDate, '2026-09-06')
  assert.equal(scoped.branchId, 2)
  assert.equal(scoped.query, ' tea ', 'the query is forwarded unchanged, as before')
  assert.equal(scoped.page, 3)

  const startOnly = buildInventoryProductsSearchParams({ ...base, range: { startDate: '2026-09-01', endDate: '' } })
  assert.equal(startOnly.startDate, '2026-09-01')
  assert.ok(!('endDate' in startOnly), 'a half-open range still sends the bound it has')
  const endOnly = buildInventoryProductsSearchParams({ ...base, range: { startDate: '', endDate: '2026-09-06' } })
  assert.equal(endOnly.endDate, '2026-09-06')
  assert.ok(!('startDate' in endOnly))
  assert.notDeepEqual(blank, scoped, 'the range must change the request, or the read cache would serve all-time rows')
})

test('scope changes reset paging and stale responses cannot replace the latest rows', async () => {
  let sequence = 0
  let rows: string[] = []
  const apply = async (promise: Promise<string[]>) => {
    const request = ++sequence
    const value = await promise
    if (request === sequence) rows = value
  }
  let resolveOld!: (rows: string[]) => void
  const old = new Promise<string[]>((resolve) => { resolveOld = resolve })
  const first = apply(old)
  await apply(Promise.resolve(['new branch']))
  resolveOld(['stale branch'])
  await first
  assert.deepEqual(rows, ['new branch'])
  assert.match(inventory, /useEffect\(\(\) => \{\s*setProductsPage\(1\)\s*\}, \[branchFilter, deferredSearch, searchMode, salesRange\.endDate, salesRange\.startDate, salesRange\.endTime, salesRange\.startTime\]\)/)
  // The cached page is keyed by scope; without the range in the key a
  // date change would keep showing the previous window's money columns.
  assert.match(inventory, /const productsScope = JSON\.stringify\(\[inventoryStatsScope, productsPage, productsPageSize, salesFigures, salesRange\.startDate, salesRange\.endDate, salesRange\.startTime, salesRange\.endTime\]\)/)
})

test('compact grouped rows expose scoped quantity, barcode, detail popup and canonical link without SKU', () => {
  assert.match(surface, /function groupInventoryProducts/)
  assert.match(surface, /function scopedProductQuantity/)
  assert.match(surface, /row\.branch_id[\s\S]{0,120}branchFilter/)
  // N10: SKU is shown nowhere else in the app (the canonical Products page
  // has no such column), so this outlier column and its mobile line go.
  assert.doesNotMatch(surface, /t\('sku'\)/)
  assert.doesNotMatch(surface, /product\.sku/)
  assert.match(surface, /const columnCount = columns\.length \+ 1/)
  assert.ok(INVENTORY_COLUMNS.some((column) => column.label === 'barcode'))
  assert.match(surface, /onClick=\{\(\) => onOpenDetail\(row\)\}/)
  assert.match(surface, /onOpenInCatalogue\(product\)/)
  assert.match(inventory, /setDetailProduct/)
  assert.match(inventory, /bos:dashboard:products-focus/)
  assert.match(inventory, /navigateTo\?\.\('products'\)/)
})

const require = createRequire(import.meta.url)
const React = require('react')
const render = require('react-dom/server').renderToStaticMarkup
const module = { exports: {} as Record<string, any> }
const compiled = transformSync(surface, { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
new Function('require', 'module', 'exports', compiled)((id: string) => {
  if (id === 'react' || id === 'react/jsx-runtime') return require(id)
  if (id.endsWith('/Sentences.tsx')) return { __esModule: true, default: ({ text }: { text?: unknown }) => text ?? null }
  if (id.includes('inventoryTableColumns')) return require('../src/components/inventory/config/inventoryTableColumns.ts')
  if (id.includes('productGrouping')) return require('../src/utils/productGrouping.ts')
  if (id.includes('unmergedTwinHint')) return { unmergedTwinHint: () => '' }
  if (id.includes('useTwinDismissalsLoader')) return { useTwinDismissals: () => new Set() }
  if (id.includes('costDisplay')) return require('../src/utils/costDisplay.ts')
  if (id.includes('acquisitionCostAccess')) return require('../src/utils/acquisitionCostAccess.ts')
  if (id.includes('AppContext')) return { useApp: () => ({ user: { role_code: 'admin', role_permissions: { all: true } }, can: () => true }) }
  return { default: () => null, TopPager: (props: { children?: unknown }) => props.children ?? null, __esModule: true }
}, module, module.exports)
const api = module.exports
const rows = [
  { id: 1, name: 'Tea', sku: 'T', barcode: '111', purchase_price_usd: 2, selling_price_usd: 4, branch_stock: [{ branch_id: 1, branch_name: 'A', quantity: 3 }] },
  { id: 2, name: 'Tea', sku: 'T', barcode: '111', purchase_price_usd: 4, selling_price_usd: 5, branch_stock: [{ branch_id: 2, branch_name: 'B', quantity: 7 }] },
]
test('real shared grouping keeps every duplicate record as its own row with its own member id and value basis', () => {
  const [group] = api.groupInventoryProducts(rows)
  assert.equal(group.rows.length, 2, 'unmerged duplicates are two rows, never one folded row (owner, 16 Nov 2026)')
  assert.deepEqual(group.rows.map((row: any) => row.__mergedProductIds), [[1], [2]])
  assert.equal(group.items.length, 2, 'the group header counts records')
  assert.equal(api.inventoryCost(group.rows[0], 'usd'), 2, 'each row shows its own cost')
  assert.equal(api.inventoryCost(group.rows[1], 'usd'), 4)
  assert.equal(api.scopedProductQuantity(group.rows[0], '1'), 3)
  assert.equal(api.scopedProductQuantity(group.rows[0], '2'), 0, 'row 1 holds nothing at branch 2')
  assert.equal(api.scopedProductQuantity(group.rows[1], '2'), 7)
  assert.equal(api.scopedProductValue(group.rows[0], group.items, '1'), 6)
  assert.equal(api.scopedProductValue(group.rows[1], group.items, 'all'), 28, 'its own quantity times its own cost')
  assert.equal(api.scopedProductValue({ id: 3 }, [{ id: 3, branch_stock: [{ branch_id: 1, quantity: 2 }] }], '1'), null)
})
const props = { columns: [...INVENTORY_COLUMNS], items: rows, total: 1, page: 1, pageSize: 20, totalPages: 1, branchFilter: '1', loading: false, error: null, serverStats: { total_products: 999, stock_value_usd: 12345 }, statsLoading: false, t: (key: string) => key, fmtUSD: (value: number) => `$${value}`, fmtKHR: (value: number) => `${value}KHR`, onPageChange: () => {}, onPageSizeChange: () => {}, onOpenDetail: () => {}, onOpenInCatalogue: () => {} }
test('actual surface restores existing-data columns, server totals, expand and gated raw-id actions', () => {
  const html = render(React.createElement(api.default, props))
  for (const label of ['cost', 'price', 'stock_val', 'branches', 'barcode']) assert.ok(html.includes(label), `${label} column should stay`)
  assert.ok(!html.includes('sku'), 'the SKU column and its mobile line are gone')
  assert.ok(!html.includes('>T<'), 'no stray SKU value survives the column removal')
  // Highlighting parity with Products.tsx: cost red column, price green column.
  assert.ok(html.includes('col-highlight-red') && html.includes('col-highlight-green'), 'cost/price carry the shared column tints')
  assert.ok(html.includes('999') && html.includes('$12345'), 'stats use server values, not one paged family')
  assert.ok(html.includes('aria-expanded="true"'))
  assert.ok(!html.includes('#1') && !html.includes('#2'), 'no row stands for several records, so no member-id chips')
  assert.ok(!html.includes('adjust_stock'), 'no permission callback means no adjust action')
  const withAdjust = render(React.createElement(api.default, { ...props, onAdjust: () => {} }))
  assert.ok(withAdjust.includes('adjust_stock'))
  assert.ok(withAdjust.includes('data-inventory-product-menu'), 'desktop product cell keeps a compact reachable action menu')
  assert.equal((html.match(/<th /g) || []).length, INVENTORY_COLUMNS.length + 1, 'desktop header drops the dedicated Actions column')
  const dataRows = Array.from(html.matchAll(/<tr class="[^"]*hover:bg-blue[^"]*">([\s\S]*?)<\/tr>/g) as Iterable<RegExpMatchArray>)
  assert.equal(dataRows.length, 2, 'two unmerged duplicates render two desktop product rows')
  const firstDataRow = dataRows[0]
  assert.ok(firstDataRow, 'the desktop row is available for cell-count parity')
  assert.equal((firstDataRow[1].match(/<td /g) || []).length, INVENTORY_COLUMNS.length + 1, 'each product row aligns with the header')
})
test('real loading/error/empty render paths and absent metrics never fake financial zero', () => {
  assert.ok(render(React.createElement(api.default, { ...props, loading: true })).includes('animate-pulse'))
  assert.ok(render(React.createElement(api.default, { ...props, error: 'LOAD FAILED' })).includes('LOAD FAILED'))
  const empty = render(React.createElement(api.default, { ...props, items: [], serverStats: null }))
  assert.ok(empty.includes('no_data'))
  assert.ok(empty.includes('—'))
  assert.ok(!empty.includes('$0'))
})

test('nullable server metrics stay each row own figure, never a sum, and a missing record is not faked', () => {
  const metrics = rows.map((row, index) => ({ ...row, display_quantity: index ? 7 : 3, stock_value_usd: index ? 28 : 6, stock_value_khr: 0, qty_sold: index ? -1 : 4, revenue_usd: index ? -5 : 20, revenue_khr: index ? -20000 : 80000, cogs_usd: index ? -2 : 8, cogs_khr: 0, profit_usd: index ? -3 : 12 }))
  const [group] = api.groupInventoryProducts(metrics)
  const [first, second] = group.rows
  assert.equal(api.mergedInventoryMetric(first, metrics, 'display_quantity'), 3)
  assert.equal(api.mergedInventoryMetric(second, metrics, 'display_quantity'), 7)
  assert.equal(api.mergedInventoryMetric(first, metrics, 'stock_value_usd'), 6)
  assert.equal(api.mergedInventoryMetric(second, metrics, 'qty_sold'), -1)
  assert.equal(api.mergedInventoryMetric(second, metrics, 'revenue_khr'), -20000)
  assert.equal(api.mergedInventoryMetric(first, metrics, 'cogs_usd'), 8)
  assert.equal(api.mergedInventoryMetric(second, metrics, 'profit_usd'), -3)
  assert.equal(api.mergedInventoryMetric(first, [{ ...metrics[0], revenue_usd: null }], 'revenue_usd'), null)
  assert.equal(api.mergedInventoryMetric(second, [metrics[0]], 'revenue_usd'), null, 'a record that is not in the page is not faked')
  assert.equal(api.mergedInventoryMetric(first, metrics, 'cogs_khr'), 0, 'explicit server zero is retained')
  const html = render(React.createElement(api.default, { ...props, items: metrics }))
  for (const label of ['net_sold', 'revenue', 'cogs', 'profit']) assert.ok(html.includes(label))
  for (const value of ['$6', '$28', '$20', '$-5', '80000KHR', '-20000KHR', '$8', '$-2', '$12', '$-3']) assert.ok(html.includes(value), value)
  assert.ok(!html.includes('$34') && !html.includes('$15'), 'no summed figure of the two records')
  const missing = render(React.createElement(api.default, { ...props, items: [{ id: 8, name: 'Unknown' }], serverStats: null }))
  assert.ok(missing.includes('—'))
  assert.ok(!missing.includes('$0'), 'missing financial metrics are not fabricated zero')
})
// N10: this table is the compactness/highlighting outlier -- it had plain
// px-3 py-2 headers with no weight and no colour, while every sibling dense
// list (Products, Sales) uses font-semibold headers, the red/green column
// tints and py-1.5 rows. Profit follows the Products page's Margin
// convention: blue normally, yellow on a loss.
test('the products table matches the sibling dense-list header weight, column tints and row density', () => {
  const positive = render(React.createElement(api.default, { ...props, items: [{ ...rows[0], id: 5, profit_usd: 12 }] }))
  assert.ok(positive.includes('text-blue-600'), 'a profit reads blue like Products margin')
  assert.ok(!positive.includes('text-yellow-600'))
  const loss = render(React.createElement(api.default, { ...props, items: [{ ...rows[0], id: 6, profit_usd: -4 }] }))
  assert.ok(loss.includes('text-yellow-600'), 'a negative profit reads yellow like a negative Products margin')
  assert.ok(positive.includes('text-red-700') && positive.includes('text-green-700'), 'cost is red and price is green like Products')
  assert.match(surface, /<table className="table-bordered /, 'the shared list heading, as Products (one table look, A231)')
  assert.doesNotMatch(surface, /<t[hd] className="[^"]*\bpy-2\b/, 'rows and headers use the compact py-1.5 rhythm')
  assert.ok(!positive.includes('py-2'), 'no rendered cell keeps the looser padding')
})

test('product stats lifecycle uses existing filtered server endpoint and scope tags hide stale results', () => {
  assert.match(inventory, /needsStatsData = .*inventorySection === 'products'/)
  assert.match(inventory, /getInventoryStats\(statsQuery\)/)
  // G37: the ranked-id key joins the scope, so a result for the text search
  // and one for the index's ranked ids never share a cached page.
  assert.match(inventory, /const inventoryStatsScope = JSON.stringify\(\[branchFilter, deferredSearch, searchMode, productSearchParamsKey\]\)/)
  assert.match(inventory, /serverStats=\{stockStatsScope === inventoryStatsScope \? stockStats : null\}/)
  assert.match(inventory, /items=\{productsResultScope === productsScope \? productsItems : \[\]\}/)
  assert.match(inventory, /onAdjust=\{canAdjustStock \? openAdjust : undefined\}/)
  // Sharing the hub range with the Products section made the stats strip's
  // three range-scoped requests reachable from a section that never draws
  // the strip; both of its loaders are gated on the strip being visible.
  assert.match(inventory, /useEffect\(\(\) => \{ if \(showInventoryStats\) void loadStatsStrip\(\) \}, \[loadStatsStrip, showInventoryStats\]\)/)
  assert.match(inventory, /if \(!isActive \|\| !syncChannel\?\.channel \|\| !showInventoryStats\) return/)
  assert.equal((inventory.match(/const showInventoryStats = /g) || []).length, 1, 'one definition, declared before its loaders')
})

test('loading, error, empty, data and pagination are separate product states', () => {
  assert.match(surface, /loading \? \(/)
  assert.match(surface, /\) : error \? \(/)
  assert.match(surface, /\) : groups\.length === 0 \? \(/)
  assert.match(surface, /groups\.map\(\(group\)/)
  assert.match(surface, /<PaginationControls[\s\S]{0,300}page=\{page\}[\s\S]{0,100}pageSize=\{pageSize\}[\s\S]{0,100}totalItems=\{total\}/)
  assert.match(inventory, /setProductsError\(error instanceof Error/)
  assert.match(inventory, /finally \{[\s\S]{0,140}setProductsLoading\(false\)/)
})
