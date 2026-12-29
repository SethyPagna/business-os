// Deleting more products than the page can undo says so before the delete, and takes its limit from the code that chooses the path.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness } from './mountedComponentHarness.ts'

const harness = await createHarness()
const words = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const t = (key: string) => words[key] || key
const app = { t, page: 'products', user: { id: 1, username: 'fixture-admin', role_code: 'admin' }, can: () => true, notify: () => {}, syncChannel: null }
const summary = { productCount: 301, productNames: ['A'], totalStockUnits: 0, branchesWithStock: 0, productsWithImages: 0, productsWithBatches: 0 }

try {
  ;(window as unknown as { api: Record<string, unknown> }).api = {}
  for (const undoable of [true, false]) {
    const surface = await harness.mount({
      component: 'components/products/DeleteConfirmModal.tsx',
      props: { t, onClose: () => {}, onConfirm: () => {}, summary, working: false, undoable },
      app,
      doubles: {},
    })
    const shows = (text: string) => surface.findAll((node) => node.textContent === text).length > 0
    assert.equal(shows(words.cannot_be_undone), !undoable, `undoable ${undoable}`)
    assert.equal(shows(words.delete_confirm_soft_delete_note), undoable, `undoable ${undoable}`)
    await surface.unmount?.()
  }
  const products = readFileSync(new URL('../src/components/products/Products.tsx', import.meta.url), 'utf8')
  assert.match(products, /undoable=\{pendingDelete\.ids\.length <= BULK_DELETE_JOB_THRESHOLD\}/)
  assert.match(products, /if \(ids\.length > BULK_DELETE_JOB_THRESHOLD\) return runBulkDeleteJobConfirmed/)
  console.log('deleteOverLimitNoUndoMounted ok')
} finally {
  await harness.close?.()
}
