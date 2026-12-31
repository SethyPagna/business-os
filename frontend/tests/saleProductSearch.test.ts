import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  mergeSaleProductSearchCandidates,
  normalizeSaleProductSearchPage,
  saleProductSearchHasMore,
} from '../src/components/sales/saleProductSearch.ts'
import { createHarness } from './mountedComponentHarness.ts'

const first = normalizeSaleProductSearchPage<{ id: number }>({
  items: [{ id: 1 }, { id: 2 }],
  page: 1,
  pageSize: 2,
  total: 5,
  totalPages: 3,
}, 1, 2)
assert.deepEqual(first, {
  items: [{ id: 1 }, { id: 2 }],
  page: 1,
  pageSize: 2,
  total: 5,
  totalPages: 3,
})
assert.equal(saleProductSearchHasMore(first), true)

assert.deepEqual(
  mergeSaleProductSearchCandidates([{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 3 }]),
  [{ id: 1 }, { id: 2 }, { id: 3 }],
  'expanded siblings repeated across family pages are de-duplicated by product id',
)

const offline = normalizeSaleProductSearchPage<{ id: number }>([{ id: 7 }, { id: 8 }], 4)
assert.equal(offline.page, 1)
assert.equal(offline.total, 2)
assert.equal(offline.totalPages, 1)
assert.equal(saleProductSearchHasMore(offline), false)

const malformed = normalizeSaleProductSearchPage({ items: 'bad', page: -3, pageSize: 0, total: -1, totalPages: 0 }, 2)
assert.deepEqual(malformed.items, [])
assert.equal(malformed.page, 1)
assert.equal(malformed.pageSize, 8)
assert.equal(malformed.total, 0)
assert.equal(malformed.totalPages, 1)

console.log('PASS sale detail product search pagination')

// "No products matched." is an answer: it may not stand while the pause before the question still runs.
const words = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))
const harness = await createHarness({ observe: ['api/methods.ts', 'api/productSearchIndex.ts'] })
try {
  const asked: string[] = []
  const t = (key: string) => words[key] || key
  const fmtUSD = (value: number) => `$${value}`
  const surface = await harness.mount({
    component: 'components/sales/SaleDetailModal.tsx',
    props: {
      sale: {
        id: 5, receipt_number: 'R-5', sale_status: 'completed', branch_id: 1, branch_name: 'Main', subtotal_usd: 9, total_usd: 9,
        items: [{ id: 11, product_id: 3, product_name: 'Item 3', quantity: 1, applied_price_usd: 9, total_usd: 9 }],
      },
      settings: {}, onClose() {}, onAddItems: async () => ({}), onAmend: async () => ({}), onLoadAmendments: async () => [], t, fmtUSD, fmtKHR: String,
    },
    app: { page: 'sales', user: { id: 1, role_code: 'admin' }, t, notify() {}, can: () => true, hasPermission: () => true, getPermissionTier: () => 'full', fmtUSD, navigateTo() {}, settings: {} },
    doubles: {
      'api/methods.ts': {
        searchProducts: async (params: Record<string, unknown>) => { asked.push(String(params.query)); return { items: [], total: 0, page: 1, pageSize: 8, totalPages: 1 } },
      } as never,
      'api/productSearchIndex.ts': {} as never,
    },
  })
  const says = () => surface.text().includes(words.add_items_no_matches)
  const box = surface.find((node) => node.tagName === 'INPUT' && node.getAttribute('id') === 'sale-add-item-search', 'the search')
  const typing = surface.type(box, 'se')
  let looks = 0
  for (let i = 0; i < 60 && !asked.length; i++) {
    await pause(25)
    if (asked.length) break
    looks++
    assert.ok(!says(), 'nothing was asked yet')
  }
  await typing
  assert.ok(looks > 5, 'the pause was looked at')
  for (let i = 0; i < 40 && !says(); i++) await pause(25)
  assert.ok(says(), 'the empty answer is said')
  assert.deepEqual(asked, ['se'])
  await surface.unmount()
  console.log('PASS the open sale says "no match" only after the answer')
} finally {
  await harness.close()
}
