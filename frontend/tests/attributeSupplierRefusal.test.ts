// "Attribute supplier" of one product: when a date already counts for another supplier, the window says so in the language of the page and stays open.
// Run: node tests/attributeSupplierRefusal.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { after } from 'node:test'
import { createHarness } from './mountedComponentHarness.ts'

const km = JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
const harness = await createHarness()
after(() => harness.close())

test('the refusal is read in Khmer, and nothing closes', async () => {
  const notices: string[] = []
  let closed = 0
  const surface = await harness.mount({
    component: 'components/products/surfaces/AttributeSupplierModal.tsx',
    app: { t: (key: string) => km[key] ?? key, language: 'km', user: { id: 1 }, settings: {}, can: () => true, hasPermission: () => true, notify() {} },
    props: {
      productId: 50, lots: [{ id: 11, lot_code: null, batch_number: 1, received_at: '2026-10-01', supplier_name: 'Beta' }],
      tr: (key: string, fallback?: string) => km[key] ?? fallback ?? key, notify: (message: unknown) => { notices.push(String(message)) }, onClose: () => { closed += 1 }, onDone() {},
    },
    doubles: {
      'api/contactsTransport.ts': { getSuppliers: async () => [{ id: 5, name: 'Kim Heng' }] },
      'api/productWriteTransport.ts': {
        backfillProductSupplier: async () => { throw Object.assign(new Error('Some of these received dates already count for Beta.'), { status: 409, code: 'supplier_already_set' }) },
      },
    },
  })
  const field = surface.find((n) => n.tagName === 'INPUT' && n.getAttribute('type') !== 'checkbox', 'the supplier field')
  await surface.call(field, 'onFocus', [{ target: field, currentTarget: field }])
  await surface.settle()
  await surface.type(field, 'Kim Heng')
  await surface.click(surface.findAll((n) => n.tagName === 'BUTTON').at(-1)!)
  await surface.settle()
  assert.deepEqual(notices, [km.supplier_already_set])
  assert.equal(closed, 0)
  await surface.unmount()
})
