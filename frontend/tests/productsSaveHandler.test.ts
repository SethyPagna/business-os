import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { beginSingleAction, finishSingleAction } from '../src/utils/actionGuards.ts'
import { omitUnauthorizedCatalogCosts } from '../src/utils/acquisitionCostAccess.ts'
import { normalizeProductGallery } from '../src/components/products/helpers/productGalleryHelpers.ts'
import { cloneHistorySnapshot, extractHistoryResultId, resolveCreatedHistorySnapshot } from '../src/utils/historyHelpers.ts'
import { UNDO_HIDDEN_VALUE_FALLBACK, undoNeedsHiddenValue } from '../src/utils/hiddenValueUndo.ts'
import { createClientRequestId } from '../src/api/requestIds.ts'
import { keepNewerUntouched, saveResolvingClashes } from '../src/components/products/helpers/productWriteHelpers.ts'

// Execute the actual wired closure and its actual gallery uploader. Only the
// network and surrounding React state are fixtures; no copied save algorithm.
const source = readFileSync(new URL('../src/components/products/Products.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('Products.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function initializer(name: string): string {
  const matches: ts.VariableDeclaration[] = []
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) matches.push(node)
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.equal(matches.length, 1, `exactly one ${name}`)
  assert.ok(matches[0].initializer)
  return matches[0].initializer!.getText(ast)
}
assert.doesNotMatch(source, /const handleSave\s*=/, 'obsolete unwired handler must remain removed')
assert.match(source, /onSave=\{\(payload, opened\) => handleSaveWithGallery\(/, 'exercise the actual ProductForm callback')
const javascript = ts.transpileModule(`const uploadGalleryImages = ${initializer('uploadGalleryImages')};
const save = ${initializer('handleSaveWithGallery')}; return save;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
type Row = Record<string, unknown>
function fixture(options: { edit?: boolean; granted?: boolean; pending?: boolean; folded?: 'stock' | 'plain'; failure?: 'api' | 'response' | 'upload' | 'refresh'; hold?: ReturnType<typeof deferred>; holdUpload?: ReturnType<typeof deferred>; holdRefresh?: ReturnType<typeof deferred>; renamedAlone?: boolean; aloneField?: string } = {}) {
  const calls: Array<{ kind: string; payload?: Row }> = []
  const notices: unknown[] = [], history: unknown[] = []
  const guard = { current: false }
  let actor = 7
  const authority = { current: { key: 'initial', revision: 0 } }
  const formIdentity = { current: { id: options.edit ? 12 : null, revision: 0 } }
  // Owner rule, 17 Nov 2026: cost entry follows product_cost_edit. 'granted' is a non-admin who holds it; the others hold
  // product_cost_view only and still get no cost in the payload (the negative control).
  const user = { id: 7, name: 'Staff', role_code: 'staff', permissions: { product_cost_view: true, product_cost_edit: options.granted === true } }
  const api = async (kind: string, payload: Row) => {
    calls.push({ kind, payload })
    if (options.hold) await options.hold.promise
    if (options.failure === 'api') throw new Error('403 permission denied')
    if (options.pending) return { success: true, pending: true, pendingActionId: 9 }
    if (options.folded === 'stock') return { success: true, id: 12, folded_into: 12, item: { id: 12, name: 'Existing' }, stock_in: { quantity: 6, branch_id: 2, lot_code: 'L1', unit_cost_usd: 2.5 } }
    if (options.folded === 'plain') return { success: true, id: 12, folded_into: 12, item: { id: 12, name: 'Existing' } }
    if (options.renamedAlone) return { success: true, id: 12, renamed_alone: [options.aloneField || 'brand'] }
    return options.failure === 'response' ? { success: false, error: 'write refused' } : { success: true, id: 12 }
  }
  const createRequest = { current: '' }
  const scope = {
    productCreateRequestRef: createRequest, createClientRequestId,
    user, isActive: true, can: () => true, productSaveAuthorityRef: authority, productSaveFormRef: formIdentity,
    captureProductWriteGuard: (extra?: () => void) => { const captured = actor; return () => { if (actor !== captured) throw new Error('stale actor'); extra?.() } },
    selected: options.edit ? { id: 12, name: 'Before' } : null,
    openedProductRef: { current: options.edit ? { id: 12, name: 'Before' } : null },
    loadProductWriteHelpers: async () => ({ keepNewerUntouched, saveResolvingClashes }),
    askToConfirm: async () => false, bulkFieldLabel: (field: string) => field,
    omitUnauthorizedCatalogCosts, beginSingleAction, finishSingleAction, productSaveInFlightRef: guard,
    t: (key: string) => key, tr: (_key: string, fallback: string) => fallback,
    cloneHistorySnapshot, normalizeProductGallery, extractHistoryResultId, resolveCreatedHistorySnapshot,
    GALLERY_UPLOAD_CONCURRENCY: 3, PRODUCT_IMAGE_UPLOAD_TIMEOUT_MS: 30000,
    runProductWriteMutation: (loader: () => Promise<unknown>) => loader(),
    productApi: {
      createProduct: (payload: Row) => api('create', payload),
      updateProduct: (_id: number, payload: Row) => api('update', payload),
      uploadProductImage: async () => {
        calls.push({ kind: 'upload' })
        if (options.holdUpload) await options.holdUpload.promise
        if (options.failure === 'upload') throw new Error('upload refused')
        return { path: 'uploads/saved.png' }
      },
    },
    notify: (...args: unknown[]) => notices.push(args),
    fetchProductsByIds: async () => {
      if (options.holdRefresh) await options.holdRefresh.promise
      if (options.failure === 'refresh') throw new Error('refresh failed after commit')
      return [{ id: 12, name: 'After' }]
    },
    buildProductIdMap: (rows: Array<{ id: number }>) => new Map(rows.map(row => [row.id, row])),
    pinnedEditedProductsRef: { current: new Map() },
    actionHistory: { pushAction: (value: unknown) => history.push(value) },
    pushCreatedProductHistory: (value: unknown) => history.push(value),
    restoreProductSnapshots: async () => {}, load: async () => {}, undoNeedsHiddenValue, UNDO_HIDDEN_VALUE_FALLBACK,
    getErrorMessage: (_error: unknown, fallback: string) => fallback,
    console: { error() {}, warn() {} },
  }
  const save = new Function(...Object.keys(scope), javascript)(...Object.values(scope)) as (form: Row) => Promise<void>
  // Re-run the actual render authority block, retaining React's ref objects.
  const renderSource = source.slice(source.indexOf('  const productSaveAuthority ='), source.indexOf('  // A product a person just saved'))
  const renderJs = ts.transpileModule(renderSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const render = (id: number | null) => {
    let refIndex = 0
    new Function('user', 'isActive', 'selected', 'can', 'canEditCosts', 'useRef', 'useEffect', renderJs)(
      user, true, id == null ? null : { id }, () => true, options.granted === true,
      () => [authority, formIdentity][refIndex++], () => {},
    )
  }
  render(options.edit ? 12 : null)
  return { save, guard, calls, notices, history, closeForm: () => render(null), switchActor: () => { actor = 99 }, revoke: () => { authority.current.revision++ } }
}
const form = { name: 'After', cost_price_usd: 3.1234, cost_price_khr: 12345.6789, purchase_price_usd: 4.5678, purchase_price_khr: 22222.3333, selling_price_usd: 9.12 }
for (const edit of [false, true]) {
  const hold = deferred(), f = fixture({ edit, hold })
  const first = f.save(form)
  await assert.rejects(f.save(form), /saving_label/)
  await tick()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].kind, edit ? 'update' : 'create')
  hold.resolve(); await first; await tick()
  assert.equal(f.guard.current, false)
  assert.equal(f.notices.length, 1)
  assert.equal(f.history.length, 1)
  for (const key of ['cost_price_usd', 'cost_price_khr', 'purchase_price_usd', 'purchase_price_khr']) assert.equal(key in f.calls[0].payload!, false)
  assert.equal(f.calls[0].payload!.selling_price_usd, 9.12)
}
for (const failure of ['api', 'response', 'upload'] as const) for (const edit of [false, true]) {
  const f = fixture({ edit, failure })
  // ProductForm clears its draft only after onSave resolves. Rejection must
  // reach that boundary, not be swallowed by a toast-only obsolete handler.
  let cleared = false
  await assert.rejects(async () => { await f.save({ ...form, image_gallery: failure === 'upload' ? ['data:image/png;base64,AA=='] : [] }); cleared = true })
  assert.equal(cleared, false)
  assert.equal(f.guard.current, false)
  assert.equal(f.notices.length, 0)
  assert.equal(f.history.length, 0)
  if (failure === 'upload') assert.deepEqual(f.calls.map(call => call.kind), ['upload'])
}
const granted = fixture({ granted: true, failure: 'refresh' })
await granted.save(form); await tick()
assert.equal(granted.calls[0].payload!.cost_price_usd, 3.1234)
assert.equal(granted.calls[0].payload!.purchase_price_usd, 4.5678)
assert.equal(granted.notices.length, 1, 'post-commit enrichment failure must not report a failed save')
assert.equal(granted.guard.current, false)
const empty = fixture()
await assert.rejects(empty.save({ name: '  ' }), /required/)
assert.equal(empty.calls.length, 0)
assert.equal(empty.guard.current, false)
console.log('PASS actual wired product save: single-flight create/edit, failure propagation, upload refusal, cost grants and post-commit refresh isolation')

// Owner, 13 Oct 2026 (review is queue-first): a Review Required save answers 202 { pending: true } and nothing is
// applied. The person is told it was submitted for review (not "updated"/"created"), the form still resolves so it
// closes, and no Undo entry is pushed for a change that has not happened (an Undo would PUT the old snapshot back).
for (const edit of [false, true]) {
  const queued = fixture({ edit, pending: true })
  await queued.save(form)
  for (let i = 0; i < 5; i++) await tick()
  assert.deepEqual(queued.calls.map(call => call.kind), [edit ? 'update' : 'create'])
  assert.deepEqual(queued.notices, [['Submitted for review -- changes will appear once approved.']], 'queued save says submitted for review')
  assert.equal(queued.history.length, 0, 'a queued save pushes no Undo entry')
  assert.equal(queued.guard.current, false)
}
// Control: the same fixture answering a direct save still reports it and keeps its Undo entry, so the assertions
// above discriminate the pending branch rather than a fixture that never pushes history.
const direct = fixture({ edit: true })
await direct.save(form)
for (let i = 0; i < 5; i++) await tick()
assert.deepEqual(direct.notices, [['product_updated']])
assert.equal(direct.history.length, 1)
// Owner ruling 16 (13 Oct 2026): a create that folds into an existing product records its typed quantity as a stock-in.
// The notice names the quantity and the product, and no "Add product" Undo entry is pushed -- that Undo is a product
// delete, which would remove the pre-existing survivor together with its stock.
for (const [folded, expected] of [['stock', 'Added 6 to existing product Existing'], ['plain', 'Added to existing product Existing']] as const) {
  const f = fixture({ folded })
  await f.save(form)
  for (let i = 0; i < 5; i++) await tick()
  assert.deepEqual(f.notices, [[expected]], 'fold notice (' + folded + ')')
  assert.equal(f.history.length, 0, 'a create that folded pushes no create-Undo entry (' + folded + ')')
  assert.equal(f.guard.current, false)
}
const unfolded = fixture()
await unfolded.save(form)
for (let i = 0; i < 5; i++) await tick()
assert.deepEqual(unfolded.notices, [['product_created']])
assert.equal(unfolded.history.length, 1, 'control: a create that did NOT fold keeps its Undo entry')
console.log('PASS create-fold: quantity in the notice, no create-Undo for a product that was not created')

// "Rename the brand everywhere" has its own History record, so the page offers no Undo of the edited product alone.
// When the others kept the old brand (the server says renamed_alone) the page Undo is offered as for any edit.
for (const [alone, entries] of [[false, 0], [true, 1]] as const) {
  const f = fixture({ edit: true, renamedAlone: alone })
  await f.save({ ...form, __brand_scope: 'all' })
  for (let i = 0; i < 5; i++) await tick()
  assert.equal(f.calls.length, 1)
  assert.equal(f.history.length, entries, 'brand rename everywhere, renamed alone ' + alone)
}
// S-7: a name that was renamed alone says nothing about the brand, which did go everywhere.
const nameAlone = fixture({ edit: true, renamedAlone: true, aloneField: 'name' })
await nameAlone.save({ ...form, __brand_scope: 'all' })
for (let i = 0; i < 5; i++) await tick()
assert.equal(nameAlone.history.length, 0)
console.log('PASS brand rename everywhere: no page Undo of one product')

console.log('PASS queued (202) product create/edit: submitted-for-review notice, no Undo entry, form resolves')


for (const edit of [false, true]) for (const change of ['switchActor', 'revoke'] as const) {
  const upload = deferred(), f = fixture({ edit, holdUpload: upload })
  const saving = f.save({ ...form, image_gallery: Array.from({ length: 5 }, () => 'data:image/png;base64,AA==') })
  await tick(); f[change](); upload.resolve()
  await assert.rejects(saving)
  assert.equal(f.calls.some(call => call.kind === 'create' || call.kind === 'update'), false, 'stale upload must not dispatch product write')
  assert.ok(f.calls.filter(call => call.kind === 'upload').length <= 3, 'remaining workers cannot dispatch after authority loss')
  assert.equal(f.notices.length, 0)
  assert.equal(f.history.length, 0)
  assert.equal(f.guard.current, false)
}
const pendingWrite = deferred(), staleWrite = fixture({ hold: pendingWrite })
const writing = staleWrite.save(form)
await tick(); staleWrite.switchActor(); pendingWrite.resolve()
await assert.rejects(writing)
assert.equal(staleWrite.notices.length, 0)
assert.equal(staleWrite.history.length, 0)
const pendingRefresh = deferred(), staleRefresh = fixture({ holdRefresh: pendingRefresh })
await staleRefresh.save(form)
staleRefresh.switchActor(); pendingRefresh.resolve(); await tick()
assert.equal(staleRefresh.history.length, 0, 'late enrichment must not publish old-account undo history')
console.log('PASS delayed product uploads, committed response and enrichment reject changed account/permission')

const normalRefresh = deferred(), normalClose = fixture({ edit: true, holdRefresh: normalRefresh })
await normalClose.save(form)
normalClose.closeForm()
normalRefresh.resolve(); await tick()
assert.equal(normalClose.notices.length, 1)
assert.equal(normalClose.history.length, 1, 'normal successful close must retain delayed edit undo history')
const revokedRefresh = deferred(), revoked = fixture({ edit: true, holdRefresh: revokedRefresh })
await revoked.save(form)
revoked.closeForm(); revoked.revoke(); revokedRefresh.resolve(); await tick()
assert.equal(revoked.history.length, 0, 'post-close permission loss must still suppress enrichment')
const formUpload = deferred(), changedForm = fixture({ edit: true, holdUpload: formUpload })
const formSave = changedForm.save({ ...form, image_gallery: ['data:image/png;base64,AA=='] })
await tick(); changedForm.closeForm(); formUpload.resolve()
await assert.rejects(formSave)
assert.equal(changedForm.calls.some(call => call.kind === 'update'), false, 'form change before commit must still block write')
console.log('PASS actual render normal-close enrichment, post-close revocation and pre-commit form fencing')

// One request id over several presses of Add product until it saves, so the Worker can refuse a second stock-in.
const retry: { failure?: 'api' } = { failure: 'api' }
const retried = fixture(retry)
await assert.rejects(retried.save(form))
await assert.rejects(retried.save(form))
delete retry.failure
await retried.save(form)
await retried.save(form)
const ids = retried.calls.map(call => String(call.payload!.client_request_id))
assert.equal(new Set(ids.slice(0, 3)).size, 1, 'one id until the save succeeds')
assert.notEqual(ids[3], ids[0], 'a new id after a success')
console.log('PASS add product keeps one request id over presses')
