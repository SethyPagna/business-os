'use strict'
// Undo, Redo, Undo of a new product: the Products page's own history code, driven against the real removal and undo routes.
// A mocked server call once hid that the undo route needs the removal's generation.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const W = require('./harness/cutover_lr_world.cjs')

const page = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'products', 'Products.tsx'), 'utf8').replace(/\r\n/g, '\n')
const start = page.indexOf('const pushCreatedProductHistory = useCallback('), end = page.indexOf('const handleVariantDone = useCallback(')
assert.ok(start > 0 && end > start, 'the create history located')
const js = ts.transpileModule(`${page.slice(start, end)}\nreturn pushCreatedProductHistory`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const sent = /undoRemoval: async \(historyId, generation\) => .*?undoActionHistory\(historyId, (\{.*?\})\)\)/.exec(page)
assert.ok(sent, 'what the page sends to the undo route located')
const undoBody = new Function('historyId', 'generation', `return ${sent[1]}`)

const STAFF = { id: 72, username: 'staff', name: 'Staff', role: 'staff', permissions: JSON.stringify({ products: true, 'products:delete': true, product_cost_view: false, 'products:supplier': false }) }

function createdProduct(user, { stock = 0 } = {}) {
  const world = W.makeWorld(null, user ? { user } : {})
  const products = world.load('routes/products.ts').default, history = world.load('routes/actionHistory.ts').default
  const db = W.build('after')
  W.seed(db, () => {
    db.exec(`UPDATE branch_batch_stock SET quantity=0 WHERE batch_id IN (500,600); UPDATE branch_stock SET quantity=0 WHERE product_id=10; UPDATE products SET stock_quantity=0, supplier='Acme' WHERE id=10;
      INSERT INTO product_images(product_id,image_path,sort_order) VALUES(10,'/uploads/a.webp',0),(10,'/uploads/b.webp',1);`)
    if (stock) db.exec(`UPDATE branch_batch_stock SET quantity=${stock} WHERE batch_id=600 AND branch_id=1; UPDATE branch_stock SET quantity=${stock} WHERE product_id=10 AND branch_id=1; UPDATE products SET stock_quantity=${stock} WHERE id=10`)
  })
  const state = () => W.plain(db.prepare(`SELECT p.is_active, p.supplier, p.cost_price_usd, (SELECT COUNT(*) FROM product_images WHERE product_id=10) pictures, (SELECT COUNT(*) FROM products WHERE name='Powder') rows FROM products p WHERE id=10`).get())
  const answer = async (promise) => {
    const res = await promise
    if (res.status >= 400) throw Object.assign(new Error(`${res.status} ${res.body.code || ''} ${res.body.error || ''}`), res.body)
    return res.body
  }
  let entry = null
  const bindings = {
    useCallback: (fn) => fn, cloneHistorySnapshot: (v) => JSON.parse(JSON.stringify(v)), snapshotHoldsStock: (s) => Number(s.stock_quantity) !== 0,
    actionHistory: { pushAction: (v) => { entry = v } }, runProductDeleteMutation: (fn) => fn(),
    productApi: {
      deleteProduct: (id, reason) => answer(W.call(products, db, 'DELETE', `/${id}`, { reason: reason ?? '' })),
      undoRemoval: (id, generation) => answer(W.call(history, db, 'POST', `/${id}/undo`, undoBody(id, generation))),
    },
    load: async () => {}, notify: () => {}, tr: (_k, f) => f,
    refuseStockUndo: async () => { throw new Error('refused: removed with stock') },
    restoreDeletedProducts: async () => { throw new Error('rebuilt a copy') },
  }
  new Function(...Object.keys(bindings), js)(...Object.values(bindings))({ id: 10, name: 'Powder', stock_quantity: stock })
  return { entry, state }
}

async function roundTrip(user, label) {
  const { entry, state } = createdProduct(user)
  const before = state()
  for (const [step, active] of [['undo', 0], ['redo', 1], ['undo', 0], ['redo', 1]]) {
    await entry[step]()
    assert.deepEqual(state(), { ...before, is_active: active }, `${label}: ${step} keeps the one record, its supplier, cost and pictures`)
  }
  console.log(`PASS ${label}: Undo, Redo, Undo, Redo on the real routes`)
}

;(async () => {
  await roundTrip(null, 'administrator')
  await roundTrip(STAFF, 'staff without cost or supplier rights')
  // Created with stock: the route would refuse the removal, so the entry says so instead of offering it.
  const { entry, state } = createdProduct(null, { stock: 5 })
  const before = state()
  assert.equal(entry.undoRefused, true)
  await assert.rejects(async () => entry.undo(), /with stock cannot be removed/)
  assert.deepEqual(state(), before)
  console.log('PASS a product created with stock: Undo says why and changes nothing')
})().catch((error) => { console.error(error); process.exit(1) })
