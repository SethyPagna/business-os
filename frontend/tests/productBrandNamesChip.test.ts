// Owner, 1 Jan 2027: brands written two ways have their own chip in Products > Conflicts, "Brand names · N"; it was inside "Category names" and was not found.
// Run: node tests/productBrandNamesChip.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, type MountedSurface } from './mountedComponentHarness.ts'

const harness = await createHarness()
const pack = (language: string) => JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>
const double = (a: string, b: string) => ({ target: a, spellings: [{ value: a, count: 3 }, { value: b, count: 1 }] })
const change = { id: 5, name: 'Item', from: 'Lips', to: 'Lip', sure: true, note: '' }

try {
  for (const language of ['en', 'km']) {
    const words = pack(language)
    let doubles = [double('Cosrx', 'COSRX'), double('Anua', 'ANUA')]
    let names = [change]
    let reads = 0
    const open = async (): Promise<MountedSurface> => harness.mount({
      component: 'components/products/ProductDataGapsSection.tsx',
      props: { t: (key: string) => words[key], notify: () => {} },
      app: { t: (key: string) => words[key] || key, user: { id: 1, role_code: 'admin', permissions: { all: true } }, can: () => true, getPermissionTier: () => 'full', notify: () => {} },
      doubles: {
        'api/productWriteTransport.ts': {
          getProductMissingDetails: async () => { reads += 1; return { products: [], brands: [], categories: ['Lip'], units: [], names, name_counts: { Lips: 1 }, brand_doubles: doubles, proposals: null } },
          getProductDataGaps: async () => ({ items: [], page_info: { page: 1, has_more: false } }),
          getProductDataGapCounts: async () => ({ unknown_cost: 0, empty_barcode: 0, placeholder_barcode: 0 }),
          mergeBrandSpellings: async () => { doubles = []; return { products: 2 } },
        },
      },
    })
    const chip = (surface: MountedSurface, kind: string) => surface.findAll((node) => node.getAttribute('data-product-data-gap-kind') === kind)[0] ?? null
    const heading = (surface: MountedSurface) => surface.findAll((node) => node.tagName === 'H3' && node.textContent === words.product_merge_heading).length

    let surface = await open()
    assert.equal(chip(surface, 'brands')?.textContent, `${words.product_brand_names_chip} · 2`, `${language}: its own chip, counting the brands`)
    assert.equal(chip(surface, 'names')!.textContent, `${words.product_names_chip} · 1`, `${language}: category names count only category names`)
    const order = surface.findAll((node) => node.getAttribute('data-product-data-gap-kind') !== null).map((node) => node.getAttribute('data-product-data-gap-kind'))
    assert.deepEqual(order.slice(0, 2), ['names', 'brands'], `${language}: the name chips stand first, so a phone does not fold them away`)
    await surface.click(chip(surface, 'names')!)
    assert.equal(heading(surface), 0, `${language}: no brands under Category names`)
    await surface.click(chip(surface, 'brands')!)
    assert.equal(heading(surface), 1, `${language}: the list with Merge is under Brand names`)
    assert.equal(reads, 1, `${language}: no new read for the chip`)
    await surface.click(surface.button(words.product_merge_button.replace('{count}', '2')))
    await surface.click(surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent === words.product_merge_button.replace('{count}', '2')).at(-1)!)
    assert.equal(chip(surface, 'brands'), null, `${language}: gone once no brand is written two ways`)
    assert.equal(chip(surface, 'unknown_cost')!.getAttribute('aria-pressed'), 'true', `${language}: back to a list, not an empty page`)
    await surface.unmount()

    names = []
    doubles = [double('Cosrx', 'COSRX')]
    surface = await open()
    assert.equal(chip(surface, 'names'), null, `${language}: brands alone do not raise Category names`)
    assert.ok(chip(surface, 'brands'))
    await surface.unmount()
  }
  console.log('PASS productBrandNamesChip')
} finally {
  await harness.close()
}
