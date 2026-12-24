import assert from 'node:assert/strict'
import { createHarness, propsOf, type MountedSurface } from './mountedComponentHarness.ts'

// Renaming a category or unit that has products opens "what happens to the
// rest?". Its buttons must work while the app only waits for that choice, and
// the save must stay locked while the preview or the write is in flight.

const harness = await createHarness()
const words: Record<string, string> = { edit: 'Edit', save: 'Save', saving: 'Saving...', cancel: 'Cancel' }
const t = (key: string) => words[key] || key
const app = {
  t,
  page: 'products',
  user: { id: 1, username: 'fixture-admin', role_code: 'admin', role_permissions: '{"all":true}' },
  can: () => true,
  notify: () => {},
  syncChannel: null,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const surfaces = [
  { kind: 'category', component: 'components/products/lookups/ManageCategoriesModal.tsx', list: 'getCategories', update: 'updateCategory' },
  { kind: 'unit', component: 'components/products/lookups/ManageUnitsModal.tsx', list: 'getUnits', update: 'updateUnit' },
]

const saveButton = (surface: MountedSurface) => surface.button(/^(Save|Saving\.\.\.)$/)
const promptShown = (surface: MountedSurface) => surface.findAll((node) => node.textContent === 'rename_choice_cancel').length > 0

try {
  for (const { kind, component, list, update } of surfaces) {
    const writes: Array<{ name: string; cascade?: string }> = []
    let preview = deferred<unknown>()
    let write = deferred<{ success: boolean }>()
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      [list]: async () => [{ id: 1, name: 'Old name' }],
      getProductLookupUsage: async () => ({ categories: [{ name: 'Old name', usage_count: 2 }], units: [{ name: 'Old name', usage_count: 2 }] }),
      [update]: (_id: number, payload: { name: string; cascade?: string }) => { writes.push(payload); return write.promise },
    }
    const surface = await harness.mount({
      component,
      props: { t, onClose: () => {} },
      app,
      doubles: { 'api/renameCascadeTransport.ts': { getRenameImpact: () => preview.promise } },
    })
    const impact = { kind, products_primary: 2, products_secondary: 0, group_rows: 0, batches: 0 }

    async function pressSave() {
      preview = deferred<unknown>()
      await surface.click(saveButton(surface))
      assert.equal(propsOf(saveButton(surface)).disabled, true, `${kind}: Save is locked while the preview loads`)
      preview.resolve(impact)
      await surface.settle()
    }

    await surface.click(surface.button('Edit'))
    await surface.type(surface.field(`${kind}-name-1`), 'New name')

    await pressSave()
    await surface.click(surface.button('rename_choice_cancel'))
    assert.equal(promptShown(surface), false, `${kind}: Cancel closes the question`)
    assert.equal(writes.length, 0, `${kind}: Cancel renames nothing`)
    assert.equal(propsOf(saveButton(surface)).disabled, false, `${kind}: Save works again after Cancel`)

    await pressSave()
    await surface.click(surface.find((node) => node.getAttribute('role') === 'dialog' && node.className.includes('z-[1060]'), 'rename backdrop'))
    assert.equal(promptShown(surface), false, `${kind}: the backdrop closes the question`)
    assert.equal(writes.length, 0, `${kind}: the backdrop renames nothing`)

    await pressSave()
    const carry = surface.button(/rename_choice_carry/)
    await surface.click(carry)
    assert.equal(writes.length, 1, `${kind}: the choice sends the rename`)
    assert.equal(writes[0].cascade, 'carry')
    assert.equal(propsOf(saveButton(surface)).disabled, true, `${kind}: Save is locked while the write runs`)
    await surface.call(saveButton(surface), 'onClick', [])
    assert.equal(writes.length, 1, `${kind}: a second press sends nothing`)
    write.resolve({ success: true })
    await surface.settle()
    await surface.unmount()
    console.log(`PASS ${kind} rename question can be answered and cancelled`)
  }
} finally {
  await harness.close()
}
