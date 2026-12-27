// The real product form: a restored draft is saved with the row it was typed over, so the server can tell what the person
// changed from what somebody else changed. An empty wholesale price that was never set stays unset.
//
// Run: node tests/productFormOpenedRow.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { createHarness, propsOf, type MountedSurface } from './mountedComponentHarness.ts'
import { keepNewerUntouched } from '../src/components/products/helpers/productWriteHelpers.ts'

const words = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const harness = await createHarness()
const user = { id: 42, organization_id: 1, organization_public_id: 'org-1', role_code: 'admin', role_permissions: { all: true } }
const app = { user, page: 'products', t: (key: string) => words[key] || '', notify() {}, settings: {}, formatDateTime: String }
const sent: Array<{ payload: Record<string, unknown>; opened: Record<string, unknown> | null }> = []
const row = { id: 7, updated_at: '2026-12-27 01:00:00', name: 'As opened', selling_price_usd: 5, selling_price_khr: 20500, wholesale_price_usd: null, wholesale_price_khr: null, cost_price_usd: 2, cost_price_khr: 8200 }

const mount = (product: Record<string, unknown>): Promise<MountedSurface> => harness.mount({
  component: 'components/products/forms/ProductForm.tsx',
  props: { product, initialTab: 'pricing', categories: [], units: [], branches: [], user, t: (key: string) => words[key] || '', usdSymbol: '$', khrSymbol: '៛', exchangeRate: 4100, onClose() {},
    onSave: async (payload: Record<string, unknown>, opened: Record<string, unknown> | null) => { sent.push({ payload, opened }) } },
  app,
  doubles: { 'api/methods.ts': { searchProducts: async () => ({ items: [] }), getProductFilters: async () => ({ categories: [], brands: [] }) } },
})
const sellingBox = (surface: MountedSurface) => {
  const label = surface.find((node) => node.tagName === 'LABEL' && node.textContent.startsWith(words.selling_price_usd_full), 'selling price')
  return surface.findAll((node) => node.tagName === 'INPUT' && node.parentNode?.parentNode === label.parentNode)[0]
}
const wait = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 1200)) })

try {
  localStorage.clear()
  const first = await mount(row)
  await first.type(sellingBox(first), '6')
  await wait()
  await first.unmount()

  // Somebody else renamed it meanwhile; the draft comes back over the newer row.
  const again = await mount({ ...row, name: 'Renamed by somebody else' })
  assert.equal(propsOf(sellingBox(again)).value, '6', 'the draft came back')
  await again.click(again.button(words.save))
  await again.click(again.findAll((n) => n.tagName === 'BUTTON' && n.textContent === words.save)[1])
  await wait()
  assert.equal(sent.length, 1, 'the save reached the host')
  assert.equal(sent[0].opened?.name, 'As opened', 'the row as it was opened, not as it is now')
  assert.equal(sent[0].payload.selling_price_usd, 6)
  assert.equal(sent[0].payload.wholesale_price_usd, null, 'a wholesale price never set is not sent as 0')
  assert.equal(sent[0].payload.wholesale_price_khr, null)
  // What Products.tsx does with the pair: an untouched field keeps the newer value, the typed one is saved.
  const now = { ...row, updated_at: '2026-12-27 02:00:00', name: 'Renamed by somebody else', cost_price_usd: 3 }
  const written = keepNewerUntouched(sent[0].payload, sent[0].opened, now)
  assert.deepEqual([written.name, written.cost_price_usd, written.selling_price_usd], ['Renamed by somebody else', 3, 6])
  await again.unmount()
  console.log('PASS a restored draft is saved against the row as it was opened; an unset wholesale price stays unset')
} finally {
  await harness.close()
}
