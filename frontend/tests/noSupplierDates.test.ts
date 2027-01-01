// Conflicts, type "No supplier": the received dates without a supplier (owner, 1 Jan 2027). Nothing is read until the type
// is chosen in the "Type" row, a page at a time, and giving a supplier takes only that product's dates off the list. Which
// dates and in which order is proved on the Worker in cloudflare/scripts/test-no-supplier-dates-pure.cjs.
// Run: node tests/noSupplierDates.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const t = (key: string) => en[key] ?? ''
const row = (id: number, product_id: number) => ({ id, product_id, product_name: `Serum ${product_id}`, barcode: `88${product_id}`, received_at: '2026-12-01 03:00:00', lot_code: '20261201', batch_number: 1, quantity: 4 })

const rects = MemoryNode.prototype.getClientRects
MemoryNode.prototype.getClientRects = function (): unknown[] { return this.isConnected ? [{}] : [] }
// The window the product's details use (its own saving is tested with it), stood in for: what it was given, and its "saved" answer.
const STAND_IN = `import React from 'react'
export default function StandIn({ lots, onDone, onClose }) {
  return React.createElement('div', null, 'dates ' + lots.map((lot) => lot.id).join(','),
    React.createElement('button', { onClick: () => { globalThis.__dateSaved = true; onDone(); onClose() } }, 'Save supplier'))
}`
const harness = await createHarness({ mutateSource: (key, code) => (key === 'components/products/surfaces/AttributeSupplierModal.tsx' ? STAND_IN : code) })
const asked: Array<Record<string, unknown>> = []
let productDates: unknown[] = []
const doubles = {
  'api/productReadTransport.ts': {
    getNoSupplierDates: async (params: { after?: string; productId?: number }) => {
      asked.push({ ...params })
      if (params.productId) return { items: (globalThis as { __dateSaved?: boolean }).__dateSaved ? [] : productDates, next: null }
      // The second date is sold out by the time the next page is read, so the server answers it again, among those with none left.
      return params.after ? { items: [{ ...row(2, 8), quantity: 0 }, row(3, 9)], next: null } : { items: [row(1, 7), row(2, 8)], next: '0~2026-12-01 03:00:00~2' }
    },
  },
  'api/productWriteTransport.ts': {
    getProductMissingDetails: async () => ({ products: [], names: [], brand_doubles: [], proposals: false, promotions: [] }),
    getProductDataGaps: async () => ({ rows: [], hasMore: false }),
    getProductDataGapCounts: async () => ({ unknown_cost: 0 }),
  },
}
const open = (component: string, user: Record<string, unknown>, can = () => true): Promise<MountedSurface> => harness.mount({
  component, props: { t, notify() {} }, app: { user, t: (key: string) => en[key] ?? key, can, notify() {} }, doubles,
})
const list = (user: Record<string, unknown>, can?: () => boolean) => open('components/products/NoSupplierDatesList.tsx', user, can)
const section = (user: Record<string, unknown>) => open('components/products/ProductDataGapsSection.tsx', user)
const rows = (surface: MountedSurface) => surface.findAll((node) => node.getAttribute('data-no-supplier-row') !== null).map((node) => node.textContent)
const chip = (surface: MountedSurface) => surface.findAll((node) => node.getAttribute('data-product-data-gap-kind') === 'no_supplier')
const admin = { id: 1, username: 'fixture', role_code: 'admin' }

try {
  {
    const surface = await section(admin)
    assert.equal(chip(surface).length, 1, 'No supplier is one of the Conflicts types')
    assert.equal(asked.length, 0, 'nothing is read until the type is chosen')
    await surface.click(chip(surface)[0])
    await surface.waitFor(() => rows(surface).length === 2, 'the first page')
    assert.deepEqual(asked, [{}])
    await surface.unmount()
  }
  {
    const surface = await section({ id: 4, username: 'seller', role_code: 'staff', permissions: { products: true } })
    assert.equal(chip(surface).length, 0, 'an account that may not see suppliers has no such type')
    await surface.unmount()
  }
  asked.length = 0
  {
    const surface = await list(admin)
    await surface.waitFor(() => rows(surface).length === 2, 'the first page')
    assert.match(rows(surface)[0], /Serum 7887.*×4Attribute supplier/)
    await surface.click(surface.button('Load more'))
    await surface.waitFor(() => rows(surface).some((text) => text.includes('Serum 9')), 'the next page')
    assert.deepEqual(rows(surface).map((text) => /Serum (\d)/.exec(text)![1]), ['7', '8', '9'], 'a date answered twice is listed once')
    assert.deepEqual(asked, [{}, { after: '0~2026-12-01 03:00:00~2' }])

    productDates = [row(1, 7), row(11, 7)]
    await surface.click(surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent === 'Attribute supplier')[0])
    await surface.waitFor(() => surface.text().includes('dates 1,11'), 'every date of the product, not only the one listed')
    await surface.click(surface.button('Save supplier'))
    await surface.waitFor(() => rows(surface).length === 2, 'that product leaves the list; the pages walked stay')
    assert.deepEqual(rows(surface).map((text) => /Serum (\d)/.exec(text)![1]), ['8', '9'])
    await surface.unmount()
  }
  {
    const surface = await list(admin, () => false)
    await surface.waitFor(() => rows(surface).length === 2, 'the list')
    assert.equal(surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent === 'Attribute supplier').length, 0, 'seen, but not assigned without the right')
    await surface.unmount()
  }
  console.log('PASS received dates without a supplier: a Conflicts type, read on demand, paged, assigned per product, shown by right')
} finally {
  MemoryNode.prototype.getClientRects = rects
  await harness.close()
}
