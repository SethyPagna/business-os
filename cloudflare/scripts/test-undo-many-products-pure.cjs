'use strict'
// C59: Undo of a change of many products. The page's own steps (the by-id read, the field restore, the lookup restore) run
// against the whole Worker: every product comes back, or nothing is written.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createExactWorld } = require('./harness/exact-world.cjs')

const page = (p) => path.join(__dirname, '..', '..', 'frontend', 'src', p)
const load = (p) => import(pathToFileURL(page(p)).href)

/** The shipped read transport, with its network and its sign-in scope replaced. `faults` are [from, to] in its source. */
async function loadTransport(faults = []) {
  const stubs = {
    './http.ts': `export const route = (key, server) => server()
      export const apiFetch = (method, url) => globalThis.__send(url)
      export const cacheGet = async () => null, cacheSet = async () => {}, cacheInvalidateWithDerived = async () => {}, requireLiveServerWrite = () => {}`,
    './queryCache.ts': 'export const writeCachedQueryResult = async () => {}, readCachedQueryResult = async () => null',
    './localMirrors.ts': 'export {}',
    './lazyLocalDb.ts': 'export {}',
    './actorReadScope.ts': 'export const captureActorReadScope = () => 0, isActorReadScopeCurrent = () => true',
  }
  const out = await require('esbuild').build({
    entryPoints: [page('api/productReadTransport.ts')], bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'error',
    plugins: [{ name: 'stubs', setup(build) {
      build.onResolve({ filter: /^\.\/(http|actorReadScope|queryCache|localMirrors|lazyLocalDb)\.ts$/ }, (args) => ({ path: args.path, namespace: 'stub' }))
      build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({ contents: stubs[args.path] }))
      build.onLoad({ filter: /productReadTransport\.ts$/ }, (args) => {
        let text = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n')
        for (const [from, to] of faults) { assert.equal(text.split(from).length, 2, `planted fault: ${from}`); text = text.replace(from, () => to) }
        return { contents: text, loader: 'ts' }
      })
    } }],
  })
  const mod = { exports: {} }
  new Function('exports', 'module', out.outputFiles[0].text)(mod.exports, mod)
  return mod.exports
}

/** The shipped lookup restore; bundled because its imports name no file ending. */
async function loadLookupSnapshots() {
  const out = await require('esbuild').build({ entryPoints: [page('components/products/lookups/productLookupSnapshots.ts')], bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'error' })
  const mod = { exports: {} }
  new Function('exports', 'module', out.outputFiles[0].text)(mod.exports, mod)
  return mod.exports
}

const FIRST = 1000
const USER = { id: 1, name: 'admin' }

async function makeWorld(tier, sourceEdits) {
  return createExactWorld({
    sourceEdits, bindings: { PLAN_TIER: tier },
    seed(w) {
      const ins = w.raw.prepare(`INSERT INTO products(id,name,barcode,category,categories,unit,unit_normalized,brand,brands,brand_compact,supplier,selling_price_usd,selling_price_khr,wholesale_price_usd,cost_price_usd,purchase_price_usd,low_stock_threshold,is_active,stock_quantity)
        VALUES(?,?,?,'Skin','Skin','pcs','pcs','Old','Old','old','Sup',10,41000,9,4,4,3,1,0)`)
      // 250 rows under 100 names: one page of the Products list holds them all.
      for (let i = 0; i < 250; i++) ins.run(FIRST + i, `Item ${String(i % 100).padStart(3, '0')}`, `88${100000 + i}`)
      w.raw.prepare("INSERT INTO categories(name) VALUES('Skin')").run()
    },
  })
}

function driver(world, transport, H, bulkOps) {
  const reads = []
  const failing = { read: 0, write: 0 }
  globalThis.__send = async (url) => {
    reads.push(url)
    if (failing.read && reads.length === failing.read) throw new Error('part not answered')
    const r = await world.send('GET', url)
    if (r.status !== 200) throw new Error(`read ${r.status}`)
    return r.json
  }
  const ok = (r) => { if (r.status >= 300) throw new Error(`${r.status} ${r.text.slice(0, 200)}`); return r.json }
  const put = async (id, body) => {
    if (id === failing.write) throw new Error('not saved')
    return ok(await world.send('PUT', `/api/products/${id}`, body))
  }
  const rows = () => world.rows(`SELECT * FROM products WHERE id >= ${FIRST} ORDER BY id`).map(({ updated_at: _, ...row }) => ({ ...row }))
  const listed = async (count) => JSON.parse(JSON.stringify((await transport.getProductsByIds(Array.from({ length: count }, (_, i) => FIRST + i))).items))
  const deps = {
    fetchProductsByIds: async (ids) => (await transport.getProductsByIds(ids)).items,
    buildPayload: (snapshot) => H.buildProductWritePayload(snapshot, USER),
    updateProduct: (id, payload) => put(id, { ...payload, restore_prices: true }),
  }
  /** Change `count` products as the bulk toolbar does, and hand back what its Undo and Redo keep. */
  async function change(count, updatesFor) {
    const before = await listed(count)
    assert.equal(before.length, count)
    const updates = new Map(before.map((row) => [Number(row.id), updatesFor(row)]))
    const run = await bulkOps.runConcurrentTasks(before, (row) => put(row.id, H.withSeen(H.buildProductBulkUpdatePayload(updates.get(Number(row.id)), row, USER), row)))
    assert.equal(run.failures.length, 0, String(run.failures[0]?.error))
    const after = before.map((row) => H.withUpdates(row, updates.get(Number(row.id))))
    const only = (id) => Object.keys(updates.get(id) || {})
    return {
      undo: () => H.restoreProductSnapshotFields(before, after, deps, only),
      redo: () => H.restoreProductSnapshotFields(after, before, deps, only),
    }
  }
  return { reads, failing, rows, listed, put, ok, deps, change }
}

const KINDS = [
  ['category', () => ({ category: 'New' })],
  ['brand', () => ({ brand: 'NewBrand' })],
  ['unit', () => ({ unit: 'box' })],
  ['supplier', () => ({ supplier: 'Other' })],
  ['low stock', () => ({ low_stock_threshold: 9 })],
  ['selling price', () => ({ selling_price_usd: 12 })],
  ['wholesale price', () => ({ wholesale_price_usd: 8 })],
  ['cost', () => ({ cost_price_usd: 6 })],
  ['price plus 1', (row) => ({ selling_price_usd: Number(row.selling_price_usd) + 1 })],
]

async function roundTrip(d, count, label, updatesFor) {
  const start = d.rows()
  const action = await d.change(count, updatesFor)
  const changed = d.rows()
  assert.equal(changed.filter((row, i) => JSON.stringify(row) !== JSON.stringify(start[i])).length, count, `${label}: written`)
  assert.deepEqual(await action.undo(), { restored: count, kept: [] }, `${label}: undo`)
  assert.deepEqual(d.rows(), start, `${label}: every row back`)
  assert.deepEqual(await action.redo(), { restored: count, kept: [] }, `${label}: redo`)
  assert.deepEqual(d.rows(), changed, `${label}: every row changed again`)
}

async function scenarios(world, transport, H, bulkOps, tier) {
  for (const count of [1, 100, 101, 250]) {
    for (const [label, updatesFor] of count === 250 ? KINDS : [KINDS[0], KINDS[8]]) {
      await world.run(() => roundTrip(driver(world, transport, H, bulkOps), count, `${tier} ${count} ${label}`, updatesFor))
    }
    console.log(`PASS ${tier}: ${count} products, Undo and Redo restore every row`)
  }

  await world.run(() => lostPart(driver(world, transport, H, bulkOps), tier))
  console.log(`PASS ${tier}: a part that is not answered writes nothing, and Undo still works after it`)

  // A product gone since is named and not counted; one that could not be saved is counted and the next try finishes.
  await world.run(async () => {
    const d = driver(world, transport, H, bulkOps)
    const start = d.rows()
    const action = await d.change(101, KINDS[0][1])
    world.stockWrite(() => world.exec(`UPDATE products SET is_active = 0 WHERE id = ${FIRST + 100}`))
    d.failing.write = FIRST + 50
    await assert.rejects(action.undo, (error) => error.message === 'not saved' && error.notRestored === 1)
    d.failing.write = 0
    const second = await action.undo()
    assert.equal(second.restored, 1)
    assert.deepEqual(second.kept.map((p) => [p.id, p.changes[0].field]), [[FIRST + 100, 'removed']])
    assert.deepEqual(d.rows().slice(0, 100), start.slice(0, 100))
  })
  console.log(`PASS ${tier}: a removed product is named, an unsaved one is counted, a second Undo finishes`)

  // The by-id read itself: 100 ids with filters, and the till's price refresh of a long cart.
  await world.run(async () => {
    const d = driver(world, transport, H, bulkOps)
    let most = 0
    const asked = []
    const db = world.live().db
    const prepare = db.prepare.bind(db)
    db.prepare = (sql) => { asked.push(sql); return prepare(sql) }
    for (const count of [97, 98, 100]) {
      const ids = Array.from({ length: count }, (_, i) => FIRST + i).join(',')
      const r = await world.send('GET', `/api/products/search?page=1&pageSize=${count}&ids=${ids}&category=Skin&brand=Old&include=branch_stock,images,batches`)
      assert.equal(r.status, 200, `${count} ids: ${r.text.slice(0, 200)}`)
      assert.equal(r.json.items.length, count)
      most = Math.max(most, r.statements)
    }
    const byId = asked.filter((sql) => /p\.id IN \(SELECT value FROM json_each/.test(sql))
    assert.ok(byId.length, 'the by-id statements were seen')
    for (const sql of byId) {
      const plan = world.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((step) => step.detail)
      assert.ok(plan.some((step) => /^SEARCH p USING INTEGER PRIMARY KEY/.test(step)) && !plan.some((step) => /^SCAN p\b/.test(step)), `not read by primary key: ${plan.join(' | ')}`)
    }
    for (const count of [98, 101, 250]) {
      const cart = Array.from({ length: count }, (_, i) => FIRST + i)
      const answer = await transport.getProductsByIds(cart, { surface: 'pos', money_precision_version: 1, metadata: '1', pricing_review: 1 })
      assert.equal(new Set(answer.items.map((row) => row.id)).size, count, `till cart of ${count}`)
      assert.ok(Array.isArray(answer.promotion_rules), 'the till still gets the promotion rules')
    }
    const one = await world.send('PUT', `/api/products/${FIRST}`, { category: 'New', restore: true, seen: { category: 'Skin' } })
    d.ok(one)
    assert.ok(most <= 50 && one.statements <= 50, `over the Free 50 statements: read ${most}, write ${one.statements}`)
    console.log(`PASS ${tier}: 98 and 100 ids answer, a till cart of 250 is read whole (statements: read ${most}, one restore ${one.statements})`)
  })

  // Manage categories: delete, then its Undo (the category is made again and every product gets it back).
  await world.run(async () => {
    const d = driver(world, transport, H, bulkOps)
    const L = await loadLookupSnapshots()
    const api = {
      searchProducts: async (params) => d.ok(await world.send('GET', `/api/products/search?${new URLSearchParams(params)}`)),
      getProductsByIds: (ids, options) => transport.getProductsByIds(ids, options),
      updateProduct: (id, body) => d.put(id, body),
    }
    const start = d.rows()
    const snapshots = await L.fetchLookupProductSnapshots({ api, field: 'category', names: ['Skin'] })
    assert.equal(snapshots.length, 250)
    const category = world.row("SELECT id FROM categories WHERE name = 'Skin'")
    d.ok(await world.send('DELETE', `/api/categories/${category.id}`, {}))
    assert.equal(world.row(`SELECT COUNT(*) n FROM products WHERE id >= ${FIRST} AND category = 'Skin'`).n, 0)
    d.ok(await world.send('POST', '/api/categories', { name: 'Skin' }))
    await L.restoreLookupProductSnapshots({ api, field: 'category', snapshots })
    assert.deepEqual(d.rows().map((r) => r.category), start.map((r) => r.category))
  })
  console.log(`PASS ${tier}: deleting a category of 250 products and undoing it gives all 250 back`)

  // The server's own records: one per act, however many products it names.
  await world.run(async () => {
    const d = driver(world, transport, H, bulkOps)
    const active = () => world.row(`SELECT COUNT(*) n FROM products WHERE id >= ${FIRST} AND is_active = 1`).n
    const replay = async (id, direction) => d.ok(await world.send('POST', `/api/action-history/${id}/${direction}`, { require_applied: true }))
    const start = d.rows()
    const brand = d.ok(await world.send('POST', '/api/products/lookups/replace', { type: 'brand', from: ['Old'], to: 'Renamed' }))
    assert.equal(brand.updatedCount, 250)
    await replay(brand.action_history_id, 'undo')
    assert.deepEqual(d.rows(), start, 'brand rename: every row back')
    await replay(brand.action_history_id, 'redo')
    assert.equal(world.row(`SELECT COUNT(*) n FROM products WHERE brand = 'Renamed'`).n, 250)
    const removed = d.ok(await world.send('POST', '/api/products/zero-quantity-delete', { ids: Array.from({ length: 250 }, (_, i) => FIRST + i) }))
    assert.equal(removed.deletedCount, 250)
    const record = world.row("SELECT id FROM action_history WHERE undo_payload LIKE '%product.cleanup_removal%' ORDER BY id DESC LIMIT 1")
    await replay(record.id, 'undo')
    assert.equal(active(), 250)
    await replay(record.id, 'redo')
    assert.equal(active(), 0)
  })
  console.log(`PASS ${tier}: a brand rename and a no-stock clean-up of 250 products undo and redo whole`)
}

// A part of the read that does not come: nothing is written.
async function lostPart(d, label) {
  const action = await d.change(250, KINDS[0][1])
  const changed = d.rows()
  d.failing.read = d.reads.length + 2
  await assert.rejects(action.undo, /part not answered/)
  assert.deepEqual(d.rows(), changed, `${label}: a failed read wrote something`)
  d.failing.read = 0
  assert.equal((await action.undo()).restored, 250)
}

// Each rule, broken on purpose, must be seen by the check above it.
async function controls(H, bulkOps) {
  const world = await makeWorld('paid')
  const real = await loadTransport()
  const first100 = await loadTransport([['if (uniqueIds.length <= 100) return readProductsPartByIds(uniqueIds, params)', 'return readProductsPartByIds(uniqueIds.slice(0, 100), params)']])
  await assert.rejects(world.run(async () => {
    const d = driver(world, real, H, bulkOps)
    d.deps.fetchProductsByIds = async (ids) => (await first100.getProductsByIds(ids)).items
    await roundTrip(d, 250, 'first 100 only', KINDS[0][1])
  }), /first 100 only: undo/)
  console.log('PASS control: reading only the first 100 ids turns the round trip red')

  const careless = await loadTransport([['last = await readProductsPartByIds(uniqueIds.slice(at, at + 100), params) as Record<string, unknown>',
    'last = await readProductsPartByIds(uniqueIds.slice(at, at + 100), params).catch(() => ({ items: [] })) as Record<string, unknown>']])
  await assert.rejects(world.run(async () => {
    const d = driver(world, real, H, bulkOps)
    d.deps.fetchProductsByIds = async (ids) => (await careless.getProductsByIds(ids)).items
    await lostPart(d, 'lost part passed over')
  }), { name: 'AssertionError' })
  console.log('PASS control: a lost part passed over turns the nothing-written check red')
  world.dispose()

  const bound = await makeWorld('paid', { bundle: [[
    'where.push("p.id IN (SELECT value FROM json_each(@byIds))")',
    'where.push("p.id IN (" + requestedIds.map((id, i) => { params["byId" + i] = id; return "@byId" + i }).join(",") + ")")',
  ]] })
  await bound.run(async () => {
    const r = await bound.send('GET', `/api/products/search?page=1&pageSize=100&ids=${Array.from({ length: 100 }, (_, i) => FIRST + i).join(',')}`)
    assert.equal(r.status, 500, 'one bound value per id must be refused')
  })
  bound.dispose()
  console.log('PASS control: one bound value per id is refused at 100 ids')
}

;(async () => {
  const H = await load('components/products/helpers/productWriteHelpers.ts')
  const bulkOps = await load('utils/bulkOps.ts')
  const transport = await loadTransport()
  for (const tier of ['paid', 'free']) {
    const world = await makeWorld(tier)
    await scenarios(world, transport, H, bulkOps, tier)
    world.dispose()
  }
  await controls(H, bulkOps)

  const source = fs.readFileSync(page('components/products/Products.tsx'), 'utf8')
  const read = source.slice(source.indexOf('const fetchProductsByIds'), source.indexOf('const patchProductRow'))
  assert.ok(read.includes('getProductsByIds(uniqueIds') && !read.includes('.slice('), 'the page asks for every id')
  assert.match(source, /fetchProductsByIds\(ids\)\.catch\(\(\) => \{\s*throw new Error\(tr\('product_undo_not_read'/)
  console.log('PASS the page asks for every id and says when nothing was changed')
})().catch((error) => { console.error(error); process.exit(1) })
