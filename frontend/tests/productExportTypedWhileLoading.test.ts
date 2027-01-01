// Export pressed while the list still loads an earlier choice reads the choice on screen, not the last one asked.
import assert from 'node:assert/strict'
import { createHarness, propsOf, MemoryNode } from './mountedComponentHarness.ts'

MemoryNode.prototype.getClientRects = function (): unknown[] { return (this as MemoryNode).isConnected ? [{}] : [] }
const USER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin', permissions: { all: true }, role_permissions: { all: true } }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(USER) } })
;(globalThis as unknown as { fetch: unknown }).fetch = async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })

const items = [{ id: 21, name: 'Soap', unit: 'pcs', selling_price_usd: 5, stock_quantity: 4, is_active: 1, images: [], batches: [], branch_stock: [] }]
const asked: Array<Record<string, unknown>> = []
const exported: Array<Record<string, unknown>> = []
let hold = false
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

try {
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
          asked.push(query)
          if (hold) await new Promise(() => {})
          return { items, total: 1, page: 1, pageSize: 50, totalPages: 1, promotion_rules: [] }
        },
        getProductFilters: async () => ({ brands: [], categories: [], suppliers: [], initials: [] }),
        getProductExportList: async (filters: Record<string, unknown>) => { exported.push(filters); return { rows: items, total: 1, stopped: false, stillCurrent: () => true } },
      },
      'api/productWriteTransport.ts': { getPossiblySameProducts: async () => ({ clusters: [] }) },
      'api/damagedLotsTransport.ts': { getTaggedLots: async () => ({ items: [] }) },
    },
  })
  await page.settle()
  const box = () => page.find((node) => node.tagName === 'INPUT' && node.getAttribute('id') === 'products-search', 'search box')
  hold = true
  await page.type(box(), 'so')
  await page.waitFor(() => asked.at(-1)?.query === 'so', 'the first choice to be asked')
  assert.equal(asked.at(-1)?.query, 'so', 'the first choice is being loaded')
  await page.type(box(), 'soap')
  // Longer than the search box waits before it asks; a busy computer is slow to run it.
  await sleep(2000)
  await page.settle()
  assert.equal(asked.at(-1)?.query, 'so', 'the next one waits behind it')
  await page.click(page.button(/manage/i))
  await page.click(page.find((node) => node.tagName === 'BUTTON' && /^export/i.test(node.textContent.trim()), 'export item'))
  await page.settle()
  await page.click(page.find((node) => node.tagName === 'BUTTON' && node.parentNode !== null && propsOf(node.parentNode)['data-export-step'] === 'check', 'check step'))
  await page.settle()
  assert.equal(exported.at(-1)?.query, 'soap', 'the export reads what the search box says')
  await page.unmount()
  console.log('productExportTypedWhileLoading: ok')
} finally { await harness.close() }
