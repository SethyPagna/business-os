// Request counts of the REAL Products page (lane 6.0.894). Stubs sit at the transport layer, so every number below is a
// request the browser would send. Before: open = possible-duplicates x1, every page/search/filter change = one more
// whole-catalog scan, plus a separate tagged-lots read after each list. After: the twins are asked for the rows of the list
// alone, each row once per products sync generation, and the list read carries the held stock of its own rows.
import assert from 'node:assert/strict'
import { act } from 'react'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const USER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin', permissions: { all: true }, role_permissions: { all: true } }
const row = (id: number, name: string) => ({
  id, name, barcode: `88500${id}`, unit: 'pcs', selling_price_usd: 5, selling_price_khr: 20500, stock: 4, stock_quantity: 4, is_active: 1, status: 'active',
  category: 'Care', brand: 'Acme', created_at: '2026-10-01 00:00:00', updated_at: '2026-10-01 00:00:00', images: [], batches: [], batch_count: 0,
  branch_stock: [{ branch_id: 1, branch_name: 'LC Store', quantity: 4 }],
})
const pageRows = (page: number) => (page === 1 ? [row(1, 'Alpha serum'), row(2, 'Beta cream')] : [row(3, 'Gamma toner'), row(4, 'Delta mask')])
const held = (productId: number) => ({ product_id: productId, product_name: `P${productId}`, branch_id: 1, branch_name: 'LC Store', condition_tag: 'damaged', quantity: 2, lot_count: 1 })

const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(USER) } })
;(globalThis as unknown as { fetch: unknown }).fetch = async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })

let failed = 0
const mounted: MountedSurface[] = []
async function check(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) } finally {
    for (const page of mounted.splice(0)) await page.unmount()
  }
}

interface Calls { search: Array<Record<string, unknown>>; duplicates: Array<readonly number[] | 'whole catalogue'>; tagged: Array<Array<number | string>> }
type Twins = (ids: readonly number[], call: number) => Promise<unknown>
type KeepBoth = () => Promise<unknown>
const twinOf = (id: number) => ({ type: 'barcode', value: `88500${id}`, severity: 'same_barcode', products: [id, id + 100].map((one) => ({ id: one, name: pageRows(id > 2 ? 2 : 1).find((r) => r.id === id)?.name, barcode: `88500${id}` })) })

async function mountProducts(options: { folded?: boolean; twins?: Twins; keepBoth?: KeepBoth } = {}) {
  const calls: Calls = { search: [], duplicates: [], tagged: [] }
  const folded = options.folded !== false
  const page = await harness.mount({
    component: '../tests/productsSyncHost.tsx',
    app: {
      t: (key: string) => key, notify: () => {}, user: USER, authReady: true, page: 'products', settings: {}, language: 'en',
      fmtUSD: (value: number) => `$${value}`, fmtKHR: (value: number) => `${value}`, usdSymbol: '$', khrSymbol: 'R', exchangeRate: 4100,
      can: () => true, hasPermission: () => true, getPermissionTier: () => 'all', canWriteToServer: true, navigateTo: () => {},
    },
    doubles: {
      'api/productReadTransport.ts': {
        searchProducts: async (query: Record<string, unknown>) => {
          calls.search.push(query)
          const items = pageRows(Number(query.page) || 1)
          return { items, total: 4, page: Number(query.page) || 1, pageSize: 2, totalPages: 2, promotion_rules: [], ...(folded ? { tagged_lots: items.map((item) => held(item.id)) } : {}) }
        },
        getProductFilters: async () => ({ brands: [], categories: [], suppliers: [], initials: [] }),
      },
      'api/productWriteTransport.ts': {
        getPossiblySameProducts: async (asked?: { ids?: readonly number[] }) => {
          calls.duplicates.push(asked?.ids ?? 'whole catalogue')
          return options.twins && asked?.ids ? options.twins(asked.ids, calls.duplicates.length) : { clusters: [] }
        },
        dismissProductDuplicateCluster: options.keepBoth ?? (async () => ({ success: true })),
      },
      'api/damagedLotsTransport.ts': {
        getTaggedLots: async (ids: Array<number | string>) => { calls.tagged.push(ids); return { items: ids.map((id) => held(Number(id))) } },
      },
    },
  })
  mounted.push(page)
  return { page, calls }
}

const sync = async (surface: MountedSurface, channel: string) => {
  await act(async () => { window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel } })) })
  await surface.settle()
}
const nextPage = (surface: MountedSurface): MemoryNode => surface.find((node) => node.tagName === 'BUTTON' && /next/i.test(`${propsOf(node)['aria-label'] ?? ''}${propsOf(node).title ?? ''}${node.textContent}`) && propsOf(node).disabled !== true, 'the next-page button')
const previousPage = (surface: MountedSurface): MemoryNode => surface.find((node) => node.tagName === 'BUTTON' && /back|prev/i.test(`${propsOf(node)['aria-label'] ?? ''}${propsOf(node).title ?? ''}${node.textContent}`) && propsOf(node).disabled !== true, 'the previous-page button')
const marks = (surface: MountedSurface): number => surface.findAll((node) => node.tagName === 'BUTTON' && /duplicate_keep_this|Keep this/.test(String(node.textContent).trim())).length

try {
  await check('open: the twins of the shown rows are asked once, and NO separate tagged-lots read', async () => {
    const { page, calls } = await mountProducts()
    assert.ok(calls.search.length >= 1, 'the list was read')
    assert.ok(String(calls.search[0].include).includes('tagged_lots'), `list read asks for tagged_lots: ${String(calls.search[0].include)}`)
    assert.deepEqual(calls.duplicates, [[1, 2]], 'one question for the two rows, never for the whole catalogue')
    assert.deepEqual(calls.tagged, [], 'tagged lots arrive with the list')
    assert.ok(page.text().includes('damaged'), 'the folded held stock is rendered')
  })

  await check('a page turn asks for the twins of its own rows, a way back asks nothing, and still no tagged-lots', async () => {
    const { page, calls } = await mountProducts()
    const searches = calls.search.length
    await page.click(nextPage(page))
    assert.ok(calls.search.length > searches, 'page 2 was read')
    assert.deepEqual(calls.duplicates, [[1, 2], [3, 4]], 'only the rows page 2 brings')
    await page.click(previousPage(page))
    assert.equal(calls.duplicates.length, 2, 'rows already asked are not asked again')
    assert.deepEqual(calls.tagged, [], 'page 2 held stock came with its list')
  })

  await check('a products sync (merge or rename) asks for the shown rows again exactly once', async () => {
    const { page, calls } = await mountProducts()
    await sync(page, 'products')
    assert.deepEqual(calls.duplicates, [[1, 2], [1, 2]], 'open + one for the sync')
  })

  await check('Keep both answered after a page turn asks for the rows on screen, whose marks stay', async () => {
    let answer: (value: unknown) => void = () => {}
    const { page, calls } = await mountProducts({ twins: async (ids) => ({ clusters: ids.filter((id) => id === 1 || id === 3).map(twinOf) }), keepBoth: () => new Promise((resolve) => { answer = resolve }) })
    await page.click(page.findAll((node) => node.tagName === 'BUTTON' && /duplicate_keep_both|Keep both/.test(String(node.textContent).trim()))[0])
    await page.click(nextPage(page))
    const shown = marks(page)
    assert.ok(shown > 0, 'Gamma toner is marked')
    await act(async () => { answer({ success: true }) })
    await page.settle()
    assert.equal(marks(page), shown, 'and still is when the answer comes')
    assert.deepEqual(calls.duplicates.at(-1), [3, 4], 'the rows of page 2 are asked again')
  })

  await check('a question that failed is asked again with the next list', async () => {
    const { page, calls } = await mountProducts({ twins: async (ids, call) => { if (call === 2) throw new Error('offline'); return { clusters: ids.filter((id) => id === 1 || id === 3).map(twinOf) } } })
    await page.click(nextPage(page))
    assert.equal(marks(page), 0, 'page 2 has no answer yet')
    await page.click(previousPage(page))
    await page.click(nextPage(page))
    assert.deepEqual(calls.duplicates, [[1, 2], [3, 4], [3, 4]])
    assert.ok(marks(page) > 0, 'Gamma toner is marked')
  })

  await check('the marks of an earlier page stay when the next page brings its own', async () => {
    const { page } = await mountProducts({ twins: async (ids) => ({ clusters: ids.filter((id) => id === 1 || id === 3).map(twinOf) }) })
    assert.ok(marks(page) > 0, 'Alpha serum is marked')
    await page.click(nextPage(page))
    assert.ok(marks(page) > 0, 'Gamma toner is marked')
    await page.click(previousPage(page))
    assert.ok(marks(page) > 0, 'Alpha serum is still marked')
  })

  await check('an answer from before a products sync never replaces the newer one', async () => {
    let late: (value: unknown) => void = () => {}
    const { page } = await mountProducts({ twins: (_ids, call) => (call === 1 ? new Promise((resolve) => { late = resolve }) : Promise.resolve({ clusters: [] })) })
    await sync(page, 'products')
    await act(async () => { late({ clusters: [twinOf(1)] }) })
    await page.settle()
    assert.equal(marks(page), 0, 'the pair was merged before the sync')
  })

  await check('a stock-only sync (inventory/sales) never asks for the twins again', async () => {
    const { page, calls } = await mountProducts()
    await sync(page, 'inventory')
    await sync(page, 'sales')
    assert.equal(calls.duplicates.length, 1)
  })

  await check('a refused fold (no Inventory view) falls back to the separate read for the visible ids', async () => {
    const { calls } = await mountProducts({ folded: false })
    assert.equal(calls.tagged.length, 1, 'one fallback read')
    assert.deepEqual([...calls.tagged[0]].map(String).sort(), ['1', '2'])
  })
} finally {
  await harness.close()
}

if (failed) {
  console.error(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nproductsRoundTrips: all checks passed')
