// The real product form: a riel price follows its dollar price at today's rate with every keystroke, until the person
// types a riel price of their own. The old form filled riel only while the box was empty, so typing 12.50 left the riel
// of the first digit (4,100). Selling, wholesale and cost alike; opening a saved product changes nothing.
//
// Run: node tests/productFormRiel.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const words = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const harness = await createHarness()
const user = { id: 42, organization_id: 1, organization_public_id: 'org-1', role_code: 'admin', role_permissions: { all: true } }
const app = { user, page: 'products', t: (key: string) => words[key] || '', notify() {}, settings: {}, formatDateTime: String }

async function mount(product: Record<string, unknown> | null): Promise<MountedSurface> {
  localStorage.clear()
  return harness.mount({
    component: 'components/products/forms/ProductForm.tsx',
    props: { product, initialTab: 'pricing', categories: [], units: [], branches: [], user, t: (key: string) => words[key] || '', usdSymbol: '$', khrSymbol: '៛', exchangeRate: 4100, onClose() {}, onSave: async () => undefined },
    app,
    doubles: { 'api/methods.ts': { searchProducts: async () => ({ items: [] }), getProductFilters: async () => ({ categories: [], brands: [] }) } },
  })
}
const box = (surface: MountedSurface, labelKey: string): MemoryNode => {
  assert.ok(words[labelKey], `en.json has ${labelKey}`)
  const label = surface.find((node) => node.tagName === 'LABEL' && node.textContent.startsWith(words[labelKey]), labelKey)
  return surface.findAll((node) => node.tagName === 'INPUT' && node.parentNode?.parentNode === label.parentNode)[0]
}
const valueOf = (node: MemoryNode): number => Number(String(propsOf(node).value ?? '').replace(/,/g, ''))
const type = async (surface: MountedSurface, labelKey: string, text: string) => {
  for (let end = 1; end <= text.length; end += 1) await surface.type(box(surface, labelKey), text.slice(0, end))
}
const apart = (surface: MountedSurface) => surface.findAll((node) => node.getAttribute('data-riel-apart') !== null).length

const TIERS = [
  ['cost', 'cost_in_usd_label', 'cost_in_khr_label'],
  ['selling', 'selling_price_usd_full', 'selling_price_khr_full'],
  ['wholesale', 'wholesale_price_usd_full', 'wholesale_price_khr_full'],
] as const

try {
  const fresh = await mount(null)
  for (const [tier, usd, khr] of TIERS) {
    await type(fresh, usd, '12.50')
    assert.equal(valueOf(box(fresh, khr)), 51250, `${tier}: riel follows every keystroke`)
    await type(fresh, usd, '13')
    assert.equal(valueOf(box(fresh, khr)), 53300, `${tier}: and keeps following`)
  }
  assert.equal(apart(fresh), 0, 'nothing to say while riel is the conversion')
  for (const [tier, usd, khr] of TIERS) {
    await type(fresh, khr, '53000')
    await type(fresh, usd, '14')
    assert.equal(valueOf(box(fresh, khr)), 53000, `${tier}: a typed riel price is left alone`)
  }
  assert.equal(apart(fresh), 3, 'the form says when the two are more than 100 riel apart')
  await type(fresh, 'selling_price_usd_full', '12.95')
  assert.equal(apart(fresh), 2, '95 riel apart is not said (53,000 against 53,095)')
  await fresh.type(box(fresh, 'selling_price_khr_full'), '')
  await type(fresh, 'selling_price_usd_full', '2')
  assert.equal(valueOf(box(fresh, 'selling_price_khr_full')), 8200, 'an emptied riel box follows again')
  await fresh.unmount()

  const saved = await mount({ id: 7, name: 'Saved', selling_price_usd: 12.5, selling_price_khr: 50000, wholesale_price_usd: 10, wholesale_price_khr: 40000, cost_price_usd: 8, cost_price_khr: 32000 })
  assert.deepEqual(TIERS.map(([, , khr]) => valueOf(box(saved, khr))), [32000, 50000, 40000], 'opening a saved product keeps its own riel prices')
  await saved.unmount()
  console.log('PASS the product form: riel follows the dollar price until a riel price is typed, and says when they are apart')
} finally {
  await harness.close()
}
