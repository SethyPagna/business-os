// Inventory > product details > Performance, with the list read without sales figures (owner, 3 Dec 2026: figures off by default).
// A window the user opens on purpose must not lose its block: a row that has no figures reads its own, for ONE product, under the
// branch and date window the list would send, shows the ordinary loading state meanwhile and the ordinary error state with Retry
// if the read fails, and never shows a number that has not arrived. A row that already has figures reads nothing.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHarness } from './mountedComponentHarness.ts'
import { buildInventoryProductsSearchParams, buildInventorySalesFiguresScope, rowHasSalesFigures } from '../src/components/inventory/inventoryProductsQuery.ts'

// Pure: when does a row count as carrying its figures, and which scope does the window read under.
{
  assert.equal(rowHasSalesFigures({ qty_sold: 0, revenue_usd: 0 }), true, 'an explicit zero is a figure')
  assert.equal(rowHasSalesFigures({ qty_sold: 3, revenue_usd: 9 }), true)
  assert.equal(rowHasSalesFigures({}), false)
  assert.equal(rowHasSalesFigures({ qty_sold: 3 }), false)
  assert.equal(rowHasSalesFigures({ qty_sold: '3', revenue_usd: '9' }), false, 'a string is not a figure')
  assert.equal(rowHasSalesFigures({ qty_sold: Number.NaN, revenue_usd: 1 }), false)
  assert.equal(rowHasSalesFigures(null), false)
  const range = { startDate: '2026-11-01', endDate: '2026-11-30', startTime: '', endTime: '' }
  for (const [branchFilter, window] of [['all', {}], ['2', range], ['2', { ...range, startTime: '08:00', endTime: '17:00' }], ['all', { startDate: '2026-11-01' }], ['x', { endDate: '2026-11-30' }]] as const) {
    const listed = buildInventoryProductsSearchParams({ branchFilter, query: '', searchMode: 'all', page: 1, pageSize: 50, range: window, salesFigures: true })
    const scope = buildInventorySalesFiguresScope(branchFilter, window)
    for (const key of ['branchId', 'startDate', 'endDate', 'createdFrom', 'createdTo'] as const) assert.equal(scope[key], listed[key], `${key} is what the list sends (${branchFilter}, ${JSON.stringify(window)})`)
  }
  assert.throws(() => buildInventorySalesFiguresScope('all', { startDate: '2026-11-01', endDate: '', startTime: '08:00', endTime: '' }), RangeError, 'an invalid window fails as the list does')
  console.log('PASS the scope is the list\'s own branch and date window, and a row\'s figures are recognised')
}

// The transport key carries the product and the whole query (route()'s cache is keyed by the channel alone) and has no local fallback.
{
  const source = fs.readFileSync(new URL('../src/api/inventoryTransport.ts', import.meta.url), 'utf8')
  const start = source.indexOf('export function getInventoryProductSalesFigures')
  const body = source.slice(start, source.indexOf('export function getInventoryBootstrap'))
  assert.ok(body.includes('`inventory:product-sales-figures:${id}:${query}`'), 'the cache key carries the product id and the branch and date window')
  assert.ok(body.includes('/api/inventory/products/${id}/sales-figures'), 'the one-product read')
  assert.ok(/undefined,\s*\{ raceLocalFallback: false, signal \}/.test(body), 'no local fallback (a failure must stay an error, never zeros) and the caller\'s signal is passed')
  console.log('PASS the transport key carries product and window, with no local fallback')
}

type Figures = Record<string, number>
type Call = { id: number; scope: Record<string, unknown>; signal: AbortSignal | undefined }
let serverUrl = ''
const harness = await createHarness({ observe: ['api/httpState.ts'] })
try {
  const admin = { id: 1, role_code: 'admin', role_permissions: { all: true } }
  const denied = { id: 2, role_code: 'cashier', role_permissions: { inventory: 'full', products: 'full' } }
  const appFor = (user: typeof admin | typeof denied) => ({ t: (key: string) => key, user, can: () => true, getPermissionTier: () => 'none', notify() {} })
  const base = { onClose() {}, fmtUSD: (value: number) => `USD[${value}]`, fmtKHR: (value: number) => `KHR[${value}]`, t: () => undefined }
  const calls: Call[] = []
  let serve: (call: Call) => Promise<Figures> = async () => ({})
  const doubles = {
    'api/httpState.ts': { getSyncServerUrl: () => serverUrl },
    'api/batchesTransport.ts': { getProductBatches: async () => ({ batches: [] }) },
    'api/inventoryTransport.ts': {
      getInventoryProductSalesFigures: async (id: number, scope: Record<string, unknown>, signal?: AbortSignal) => {
        const call = { id: Number(id), scope, signal }
        calls.push(call)
        return { id: Number(id), ...(await serve(call)) }
      },
    },
  }
  const full: Figures = { qty_sold: 37, revenue_usd: 130, revenue_khr: 520000, cogs_usd: 80, cogs_khr: 320000, cogs_unknown_lines: 0, profit_usd: 50, store_discount_usd: 0, store_discount_khr: 0, membership_discount_usd: 0, membership_discount_khr: 0 }
  const noCost: Figures = Object.fromEntries(Object.entries(full).filter(([key]) => !['cogs_usd', 'cogs_khr', 'cogs_unknown_lines', 'profit_usd'].includes(key)))
  const listRow = (extra: Record<string, unknown> = {}) => ({ id: 7, name: 'Synthetic serum', unit: 'pcs', stock_quantity: 12, selling_price_usd: 2, branch_stock: [], ...extra })
  const scope = { branchId: 2, startDate: '2026-11-01', endDate: '2026-11-30' }
  const mount = (user: typeof admin | typeof denied, product: Record<string, unknown>, salesScope: Record<string, unknown> | null | undefined = scope) =>
    harness.mount({ component: 'components/inventory/ProductDetailModal.tsx', props: { ...base, product, salesScope }, app: appFor(user), doubles })

  // 1. A row without figures: loading first and no number, then the figures of that one product, read once under the list's window.
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  serve = async () => { await gate; return full }
  const opened = await mount(admin, listRow())
  assert.equal(calls.length, 1, 'one read for the one product')
  assert.equal(calls[0].id, 7)
  assert.deepEqual(calls[0].scope, scope, 'under the branch and date window the list would send')
  let text = opened.text()
  assert.ok(text.includes('Performance') && text.includes('Loading...'), 'the block is there, in its loading state')
  assert.ok(!text.includes('Net Sold') && !text.includes('USD[130]') && !text.includes('USD[0]') && !/\b37\b/.test(text), 'no figure, and no zero, before the read lands')
  release()
  await opened.waitFor(() => opened.text().includes('Net Sold'), 'the figures')
  text = opened.text()
  assert.ok(text.includes('37') && text.includes('USD[130]') && text.includes('COGS') && text.includes('USD[80]') && text.includes('Profit') && text.includes('USD[50]'), 'the figures that arrived, with cost for a user who holds the grant')
  assert.ok(!text.includes('Loading...'))
  assert.equal(calls.length, 1, 'no second read')
  await opened.unmount()
  console.log('PASS a row without figures shows its block: loading first, then its own read, once')

  // 2. A row that already has figures uses them and reads nothing.
  calls.length = 0
  const carried = await mount(admin, listRow({ qty_sold: 5, revenue_usd: 20, cogs_usd: 8 }))
  await carried.settle()
  assert.equal(calls.length, 0, 'no read when the row carries its figures')
  text = carried.text()
  assert.ok(text.includes('Net Sold') && text.includes('USD[20]') && text.includes('USD[8]') && text.includes('USD[12]') && !text.includes('Loading...'), 'the row\'s own figures, profit from them')
  await carried.unmount()
  console.log('PASS a row with figures is drawn from them with no second read')

  // 3. Without the cost grant: no COGS and no profit, even if a server double sent them.
  calls.length = 0
  serve = async () => noCost
  const plain = await mount(denied, listRow({ id: 8 }))
  await plain.waitFor(() => plain.text().includes('Net Sold'), 'the figures')
  text = plain.text()
  assert.ok(text.includes('USD[130]') && !text.includes('COGS') && !text.includes('Profit') && !text.includes('USD[80]') && !text.includes('USD[50]'), 'revenue yes, COGS and profit no')
  await plain.unmount()
  serve = async () => full
  const leaky = await mount(denied, listRow({ id: 9 }))
  await leaky.waitFor(() => leaky.text().includes('Net Sold'), 'the figures')
  text = leaky.text()
  assert.ok(!text.includes('COGS') && !text.includes('Profit') && !text.includes('USD[80]') && !text.includes('USD[50]'), 'cost figures are not drawn for a user without the grant')
  await leaky.unmount()
  const costless = await (async () => {
    serve = async () => noCost
    const surface = await mount(admin, listRow({ id: 10 }))
    await surface.waitFor(() => surface.text().includes('Net Sold'), 'the figures')
    const shown = surface.text()
    await surface.unmount()
    return shown
  })()
  assert.ok(!costless.includes('COGS') && !costless.includes('USD[0]'), 'a cost figure that did not arrive is not drawn as 0 either')
  console.log('PASS COGS and profit are absent without the cost grant, and never drawn as 0')

  // 4. A failed read shows the error state, no figure, and Retry reads again.
  calls.length = 0
  let fail = true
  serve = async () => { if (fail) throw new Error('figures unavailable'); return full }
  const failing = await mount(admin, listRow({ id: 11 }))
  await failing.waitFor(() => failing.text().includes('figures unavailable'), 'the failure')
  text = failing.text()
  assert.ok(!text.includes('Net Sold') && !text.includes('USD[0]') && !text.includes('Loading...'), 'an error, not zeros and not a spinner')
  fail = false
  await failing.click(failing.button(/Retry/))
  await failing.waitFor(() => failing.text().includes('USD[130]'), 'the figures after Retry')
  assert.equal(calls.length, 2, 'Retry is one more read')
  await failing.unmount()
  console.log('PASS a failed read shows the error state and Retry reads again')

  // 5. An invalid list window cannot be read: the error state, no read.
  calls.length = 0
  const invalid = await mount(admin, listRow({ id: 12 }), null)
  await invalid.settle()
  assert.equal(calls.length, 0)
  assert.ok(invalid.text().includes('Failed to load data') && !invalid.text().includes('Net Sold'), 'the error state, never zeros')
  await invalid.unmount()
  console.log('PASS an invalid window shows the error state without a read')

  // 6. Switching product drops the late answer of the first and cancels its read; closing cancels the read.
  calls.length = 0
  let releaseSlow!: () => void
  const slow = new Promise<void>((resolve) => { releaseSlow = resolve })
  serve = async (call) => {
    if (call.id === 31) { await slow; return { ...full, qty_sold: 999, revenue_usd: 999 } }
    return { ...full, qty_sold: 42, revenue_usd: 7 }
  }
  const switching = await mount(admin, listRow({ id: 31 }))
  await switching.render({ ...base, product: listRow({ id: 32 }), salesScope: scope })
  await switching.waitFor(() => switching.text().includes('USD[7]'), 'the second product\'s figures')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].signal?.aborted, true, 'the first product\'s read was cancelled when the window switched')
  releaseSlow()
  await switching.settle()
  assert.ok(!switching.text().includes('999'), 'the first product\'s late answer never shows under the second')
  assert.ok(switching.text().includes('42') && switching.text().includes('USD[7]'))
  await switching.unmount()
  assert.equal(calls[1].signal?.aborted, true, 'closing the window cancels its read')
  console.log('PASS a switch or a close cancels the read and a late answer is dropped')

  // 7. The same product under another window is another read.
  calls.length = 0
  serve = async () => full
  const moved = await mount(admin, listRow({ id: 51 }))
  await moved.waitFor(() => moved.text().includes('Net Sold'), 'the figures')
  await moved.render({ ...base, product: listRow({ id: 51 }), salesScope: { ...scope, endDate: '2026-12-31' } })
  await moved.waitFor(() => calls.length === 2, 'a read under the new window')
  assert.deepEqual(calls.map((call) => call.scope.endDate), ['2026-11-30', '2026-12-31'])
  await moved.unmount()
  console.log('PASS a different date window is a different read')

  // 8. A card with no product id (a stock movement whose product is gone) reads nothing, and the card built from a movement never borrows the movement's own id.
  calls.length = 0
  const orphan = await mount(admin, listRow({ id: 0 }))
  await orphan.settle()
  assert.equal(calls.length, 0, 'no read without a product id')
  assert.ok(!orphan.text().includes('Net Sold'), 'no figures block for a card with no product')
  await orphan.unmount()
  const inventorySource = fs.readFileSync(new URL('../src/components/inventory/Inventory.tsx', import.meta.url), 'utf8')
  const fallback = inventorySource.slice(inventorySource.indexOf('const openMovementProductDetail'), inventorySource.indexOf('const transferErrorMessage'))
  assert.match(fallback, /setDetailProduct\(\{\s*(?:\/\/[^\n]*\n\s*)*id: productId,/, 'the movement-built card carries the product id or 0')
  assert.doesNotMatch(fallback, /id:[^\n]*movement\??\.id/, 'never the movement id as a product id')
  console.log('PASS a card with no product id reads nothing, and a movement never lends its id')
} finally {
  await harness.close()
}
