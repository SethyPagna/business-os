'use strict'
// "View supplier" (product_supplier_view, lib/acquisitionCostAccess.ts), owner 26 Dec 2026: the supplier of a product is shown only to a person who
// holds it. Administrator always; an absent value means no. The server leaves the field out of every product answer and refuses to filter or
// list by it; a supplier can still be chosen when stock is received, and a blank from someone who cannot see it never clears the stored one.
//
// Run: node scripts/test-supplier-view-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { transformSync } = require('esbuild')

const root = path.join(__dirname, '..')
const cache = new Map()
function load(relative) {
  const file = path.resolve(root, relative)
  if (cache.has(file)) return cache.get(file).exports
  const mod = { exports: {} }
  cache.set(file, mod)
  const code = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs', target: 'es2022' }).code
  new Function('require', 'module', 'exports', code)((id) => (id.startsWith('.') ? load(path.relative(root, path.resolve(path.dirname(file), id)) + '.ts') : require(id)), mod, mod.exports)
  return mod.exports
}
const source = (relative) => fs.readFileSync(path.join(root, relative), 'utf8').replace(/\r\n/g, '\n')
const access = load('src/lib/acquisitionCostAccess.ts')
const { DEFAULT_ROLE_PERMISSIONS } = load('src/lib/roleDefaults.ts')

let passed = 0
const waiting = []
const check = (name, fn) => { waiting.push(Promise.resolve(fn()).then(() => { passed += 1; console.log(`PASS ${name}`) })) }
const user = (permissions, role = 'employee') => ({ role_code: role, role_permissions: JSON.stringify(permissions) })
const ADMIN = user({}, 'admin')
const EMPLOYEE = user(DEFAULT_ROLE_PERMISSIONS.employee)
const MANAGER = user(DEFAULT_ROLE_PERMISSIONS.manager, 'manager')

check('administrator and a full role hold it, the Employee default does not, absent is no', () => {
  assert.equal(access.canViewSupplier(ADMIN), true)
  assert.equal(access.canViewSupplier(MANAGER), true)
  assert.equal(access.canViewSupplier(EMPLOYEE), false)
  assert.equal(access.canViewSupplier(user({ products: true })), false)
  assert.equal(access.canViewSupplier(user({ products: true, product_supplier_view: true })), true)
  assert.equal(access.canViewSupplier(null), false)
})

const answer = () => ({
  items: [{ id: 1, name: 'Toner', supplier: 'Acme', lots: [{ id: 2, supplier_name: 'Acme', supplier_id: 5, quantity: 3 }] }],
  filters: { brands: ['A'], suppliers: ['Acme', 'Beta'] },
  suppliers: [{ supplier_id: 5, supplier_name: 'Acme', units: 4 }],
  sessions: [{ batch_supplier_name: 'Acme', batch_supplier_id: 5, supplier_state_count: 2, total: 1 }],
  history: [{ undo_payload: JSON.stringify({ before: { supplier: 'Acme', name: 'Toner' } }), details: 'plain words' }, { field: 'supplier', old: 'Acme', new: 'Beta' }],
  returns_total: { supplier_compensation_usd: 4, supplier_loss_usd: 1 },
})

check('a holder gets the answer untouched; anyone else gets no supplier anywhere and nothing is changed in place', () => {
  const original = answer()
  assert.equal(access.projectSupplier(original, ADMIN), original)
  const hidden = access.projectSupplier(original, EMPLOYEE)
  assert.deepEqual(original, answer(), 'the cached object stays whole')
  assert.ok(!JSON.stringify(hidden).includes('Acme') && !JSON.stringify(hidden).includes('Beta'), JSON.stringify(hidden))
  assert.deepEqual(hidden.filters, { brands: ['A'], suppliers: [] })
  assert.deepEqual(hidden.suppliers, [])
  assert.equal(hidden.items[0].name, 'Toner')
  assert.equal(hidden.items[0].lots[0].quantity, 3)
  assert.equal('supplier' in hidden.items[0], false)
  assert.equal(JSON.parse(hidden.history[0].undo_payload).before.name, 'Toner')
  assert.deepEqual(hidden.returns_total, { supplier_compensation_usd: 4, supplier_loss_usd: 1 }, 'money keys are not a supplier name')
})

check('a blank supplier from a person who cannot see it is not a change; a chosen one still is one', () => {
  const blank = { name: 'x', supplier: '', supplier_name: null, supplier_id: null }
  access.dropUnseenBlankSupplier(blank, EMPLOYEE)
  assert.deepEqual(blank, { name: 'x' })
  const chosen = { supplier_name: 'Acme', supplier_id: 5 }
  access.dropUnseenBlankSupplier(chosen, EMPLOYEE)
  assert.deepEqual(chosen, { supplier_name: 'Acme', supplier_id: 5 })
  const holder = { supplier: '' }
  access.dropUnseenBlankSupplier(holder, ADMIN)
  assert.deepEqual(holder, { supplier: '' }, 'a holder can still clear it')
})

check('filtering by supplier is refused without the right', () => {
  assert.equal(access.asksBySupplier({ supplier: 'Acme' }), true)
  assert.equal(access.asksBySupplier({ supplierId: '5' }), true)
  assert.equal(access.asksBySupplier({ supplier_id: '5' }), true)
  assert.equal(access.asksBySupplier({ supplier: 'all' }), false)
  assert.equal(access.asksBySupplier({ supplier: '', brand: 'A' }), false)
})

check('every route file that answers with product data is behind the same wall', () => {
  for (const file of ['products', 'inventory', 'batches', 'stockInCommit', 'actionHistory', 'reviewQueue', 'importJobs', 'branches', 'sales', 'returns']) {
    assert.match(source(`src/routes/${file}.ts`), /app\.use\('\*', acquisitionCostResponses\)/, file)
  }
  const compat = source('src/routes/compat.ts')
  for (const spot of ['/system/audit-logs', '/dashboard', '/dashboard/*', '/analytics']) assert.ok(compat.includes(`app.use('${spot}', acquisitionCostResponses)`), spot)
  assert.match(source('src/lib/inventoryCheckList.ts'), /body = projectSupplier\(body, user\)/)
})

check('the installed wall hides the field and refuses the filter; the supplier directory and returns keep their records', () => {
  const run = async (path, permissions, query = {}) => {
    let answer = null
    const c = { req: { path, method: 'GET', query: () => query }, get: () => user(permissions), header: () => {}, json: (body, status = 200) => { answer = { body, status }; return answer } }
    const refused = await access.acquisitionCostResponses(c, async () => { c.json({ supplier: 'Acme', name: 'Toner' }) })
    return refused ?? answer
  }
  return Promise.all([
    run('/api/products/search', { products: true }),
    run('/api/products/search', { products: true, product_supplier_view: true }),
    run('/api/products/search', { products: true }, { supplier: 'Acme' }),
    run('/api/suppliers', { contacts_suppliers: true }),
    run('/api/returns', { returns: true }),
  ]).then(([hidden, shown, filtered, directory, returns]) => {
    assert.deepEqual(hidden.body, { name: 'Toner' })
    assert.equal(shown.body.supplier, 'Acme')
    assert.equal(filtered.status, 403)
    assert.equal(directory.body.supplier, 'Acme')
    assert.equal(returns.body.supplier, 'Acme')
  })
})

check('the routes that list by supplier, write a supplier or search its name check the right', () => {
  const products = source('src/routes/products.ts')
  const contacts = source('src/routes/contacts.ts')
  const route = (text, head, length = 700) => { const at = text.indexOf(head); assert.ok(at >= 0, head); return text.slice(at, at + length) }
  assert.match(route(products, "app.get('/:id/supplier-purchases'"), /canViewSupplier/)
  assert.match(route(products, "app.post('/:id/suppliers/backfill'"), /canViewSupplier/)
  // The Suppliers part of Contacts has its own right, for the directory, the purchases and the invoices alike.
  // The one exception writes the supplier of products' received dates, so it asks what the product backfill asks.
  assert.match(route(contacts, "app.post('/suppliers/attribute-lots'"), /canViewSupplier/)
  assert.equal(contacts.match(/canViewSupplier\(/g).length, 1, 'the directory, purchases and invoices keep the section right alone')
  assert.match(route(products, "app.post('/variant'", 3000), /copyUnseenSupplier\(body, user, name/)
  assert.match(route(products, "app.post('/lookups/replace'", 1500), /canViewSupplier/)
  assert.match(route(products, "app.get('/stock-in-sessions'", 900), /canViewSupplier/)
  assert.match(route(products, "app.put('/:id'", 15000), /dropUnseenBlankSupplier\(body, user\)[\s\S]*getActionTier\(user, 'products', 'supplier'\)/, 'the blank is dropped before the edit right is judged')
  assert.match(source('src/routes/batches.ts'), /dropUnseenBlankSupplier\(body[^\n]*\n[\s\S]{0,600}lotSupplierChanged/)
  assert.match(source('src/routes/inventory.ts'), /dropUnseenBlankSupplier\(body[\s\S]{0,400}applyStockInLineEdit/)
})

check('a new variant takes the supplier its author cannot see, from the product of the same name only', async () => {
  const reads = []
  const read = async (id) => { reads.push(id); return { name: ' Toner ', supplier: 'Acme' } }
  const run = async (body, who, name = 'toner') => { await access.copyUnseenSupplier(body, who, name, read); return body }
  assert.deepEqual(await run({ supplier: '', supplier_from_product_id: 7 }, EMPLOYEE), { supplier: 'Acme' })
  assert.deepEqual(reads, [7])
  assert.deepEqual(await run({ supplier: 'Beta', supplier_from_product_id: 7 }, EMPLOYEE), { supplier: 'Beta' }, 'a typed supplier stays')
  assert.deepEqual(await run({ supplier: '', supplier_from_product_id: 7 }, ADMIN), { supplier: '' }, 'a person who sees it may leave it empty')
  assert.deepEqual(await run({ supplier: '', supplier_from_product_id: 'x' }, EMPLOYEE), { supplier: '' })
  assert.deepEqual(await run({ supplier: '' }, EMPLOYEE), { supplier: '' })
  assert.equal(reads.length, 1, 'nothing else reads a product')
  assert.deepEqual(await run({ supplier: '', supplier_from_product_id: 7 }, EMPLOYEE, 'Serum'), { supplier: '' }, 'another product gives nothing away')
})

Promise.all(waiting).then(() => console.log(`${passed} checks passed`)).catch((error) => { console.error(error); process.exitCode = 1 })
