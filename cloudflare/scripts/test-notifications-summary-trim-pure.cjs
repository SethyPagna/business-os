'use strict'
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
// GET /api/notifications/summary: counts + a 50-item inventory preview, with the expensive
// sections answered from the Cache API: loyalty between the writes that bump its versions, and (since the
// owner's 11 Nov "up to 5 minutes old" decision) inventory, expiry and supplier credit for the plan's
// notificationSectionCacheSeconds whatever the versions do, recomputed at once for ?fresh=1 (the actor's own write).
//
// Loads the REAL routes/notifications.ts and the REAL lib/cache.ts against an in-memory SQLite
// database with every migration applied. Only Worker seams are stubbed: the session, the Cache API
// (a Map keyed by URL, like caches.default) and KV (a Map holding the cache version counters).
// The database handle counts every statement and every row it returns, so each claim is a number:
//
//   BEFORE (the removed code, restated below as BASELINE_INVENTORY_SQL and run on the same data):
//     one statement returning every flagged product, up to 5,000 rows, all serialised to the client;
//   AFTER:
//     the same single pass but 50 rows returned, an exact count from window aggregates, and on a
//     cache hit zero statements for inventory, expiry and loyalty.
//
// Each case is discriminating: the baseline comparison fails if the order, the count or the summary
// text drifts; the invalidation cases fail if a cache does not turn over on the right version bump
// (and the "not before the bump" half fails if nothing is cached at all).
//
// Run: node scripts/test-notifications-summary-trim-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const SRC = path.join(__dirname, '..', 'src')

// ---- database with statement + row accounting ---------------------------------------------------
const raw = openDb(loadAll())
assert.throws(() => raw.db.prepare("INSERT INTO products(name) VALUES('unadmitted guard control')").run(), /stock_transaction_required/)
raw.db.limits.exprDepth = 100
const ledger = []
function category(sql) {
  if (/out_of_stock_threshold/.test(sql) && /FROM products/.test(sql)) return 'inventory'
  if (/expiry_date/.test(sql) && /FROM products/.test(sql)) return 'expiry'
  if (/credit_due_date/.test(sql) && /FROM product_batches/.test(sql)) return 'supplier_credit'
  if (/loyalty-ledger|GROUP BY customer_id/.test(sql) || /FROM customers WHERE id IN/.test(sql)) return 'loyalty'
  if (/loyalty_points_enabled'/.test(sql)) return 'loyalty'
  if (/FROM sales/.test(sql)) return 'sales'
  if (/cache_versions/.test(sql)) return 'versions'
  if (/FROM settings/.test(sql)) return 'settings'
  return 'other'
}
// One-shot seam (B8): runs while the inventory producer's statement is in flight, i.e. a write landing DURING the producer.
let duringInventoryProducer = null
const db = {
  prepare(sql) {
    const stmt = raw.prepare(sql)
    const note = (values) => ledger.push({ category: category(sql), rows: values.length, bytes: Buffer.byteLength(JSON.stringify(values)), sql })
    return {
      all: async (params) => {
        const rows = stmt.all(params) ?? []
        note(rows)
        if (duringInventoryProducer && category(sql) === 'inventory') { const hook = duringInventoryProducer; duringInventoryProducer = null; await hook() }
        return rows
      },
      get: async (params) => { const row = stmt.get(params) ?? null; note(row ? [row] : []); return row },
      run: async (params) => { const info = stmt.run(params); return { changes: info.meta?.changes ?? 0, lastInsertRowid: Number(info.meta?.last_row_id ?? 0) } },
    }
  },
  batch: (items) => raw.batch(items),
  exec: (sql) => raw.exec(sql),
}
const statements = (name) => ledger.filter((entry) => entry.category === name).length
const rowsOf = (name) => ledger.filter((entry) => entry.category === name).reduce((sum, entry) => sum + entry.rows, 0)

// ---- module loader (relative requires resolved from src/, like the other route harnesses) --------
let currentUser = null
const overrides = {
  '../lib/db': { getDb: () => db },
  './db': { getDb: () => db },
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', currentUser); return next() } },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
}
const modules = new Map()
// The plan limit tables are frozen, so a sentinel limit is never written into them: the routes get a wrapper of planTier whose getPlanLimits returns a COPY of the real table with the sentinel on top.
let planSentinels = {}
const realPlanTier = (() => {
  const real = ts.transpileModule(fs.readFileSync(path.join(SRC, 'lib/planTier.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: path.join(SRC, 'lib/planTier.ts') }).outputText
  const m = { exports: {} }
  new Function('require', 'module', 'exports', real)(require, m, m.exports)
  return m.exports
})()
const planTierWithSentinels = {
  ...realPlanTier,
  getPlanLimits: (e) => { const limits = realPlanTier.getPlanLimits(e); return limits.tier in planSentinels ? { ...limits, notificationSectionCacheSeconds: planSentinels[limits.tier] } : limits },
}
overrides['../lib/planTier'] = planTierWithSentinels
overrides['./planTier'] = planTierWithSentinels
modules.set('lib/planTier.ts', { exports: realPlanTier })
function load(rel) {
  if (modules.has(rel)) return modules.get(rel).exports
  const output = ts.transpileModule(fs.readFileSync(path.join(SRC, rel), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: path.join(SRC, rel),
  }).outputText
  const mod = { exports: {} }
  modules.set(rel, mod)
  const localRequire = (request) => {
    if (Object.prototype.hasOwnProperty.call(overrides, request)) return overrides[request]
    if (!request.startsWith('.')) return require(request)
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
    return load(resolved.endsWith('.ts') ? resolved : `${resolved}.ts`)
  }
  new Function('require', 'module', 'exports', output)(localRequire, mod, mod.exports)
  return mod.exports
}

// ---- Cache API + KV stand-ins ---------------------------------------------------------------------
const cacheStore = new Map()
globalThis.caches = {
  default: {
    async match(request) { const hit = cacheStore.get(request.url); return hit ? hit.clone() : undefined },
    async put(request, response) { cacheStore.set(request.url, response) },
  },
}
const kv = new Map()
let kvReads = 0
const env = {
  DB: raw,
  PLAN_TIER: process.env.TEST_PLAN_TIER === 'free' ? 'free' : 'paid',
  // A shop without a Google client gets no Drive notice; this one can connect.
  GOOGLE_DRIVE_CLIENT_ID: 'client-id.apps.googleusercontent.com',
  CACHE: {
    async get(key) { kvReads += 1; return kv.has(key) ? kv.get(key) : null },
    async put(key, value) { kv.set(key, String(value)) },
    async delete(key) { kv.delete(key) },
  },
}
const pending = []
const executionCtx = { waitUntil: (promise) => { pending.push(Promise.resolve(promise).catch(() => {})) }, passThroughOnException() {} }
const app = load('routes/notifications.ts').default
const cacheModule = load('lib/cache.ts')
const lowStock = load('lib/lowStockSettings.ts')

async function call(method, pathname, user) {
  currentUser = user
  ledger.length = 0
  const res = await app.request(`http://local${pathname}`, { method }, env, executionCtx)
  await Promise.all(pending.splice(0))
  const text = await res.text()
  return { status: res.status, bytes: Buffer.byteLength(text), json: text ? JSON.parse(text) : null }
}
const ADMIN = { id: 1, username: 'owner', name: 'Owner', role_code: 'admin', permissions: '{}' }
const CASHIER = { id: 2, username: 'cashier', name: 'Cashier', role_code: 'staff', permissions: JSON.stringify({ sales: true }) }
const STOCK_ONLY = { id: 3, username: 'stock', name: 'Stock', role_code: 'staff', permissions: JSON.stringify({ inventory: true }) }
const summary = (user = ADMIN, query = '') => call('GET', `/summary${query}`, user)
const freshSummary = (user = ADMIN) => summary(user, '?fresh=1')
// What an actor's own write does before the bell asks again: the writer bumps its data versions (a stock move bumps 'stock' and/or 'products') and then ?fresh=1.
// ?fresh=1 alone recomputes only when a version moved (see the B2 cases), so every case below that changed rows behind the cache goes through this.
const ownWriteFresh = async (user = ADMIN) => { await cacheModule.bumpVersion(env, 'products'); await cacheModule.bumpVersion(env, 'stock'); return freshSummary(user) }
const section = (body, id) => (body.json.sections || []).find((entry) => entry.id === id)

// ---- fixtures ---------------------------------------------------------------------------------------
// 330 flagged products with deliberate ties (equal quantity, different names; an out-of-stock row
// whose own threshold lifts it above the global one) plus 40 healthy and 5 inactive ones.
function seedProducts() {
  return seedStockFixture(raw.db, () => {
  const insert = raw.db.prepare('INSERT INTO products (name, stock_quantity, out_of_stock_threshold, low_stock_threshold, is_active) VALUES (?, ?, ?, ?, ?)')
  for (let i = 0; i < 120; i += 1) insert.run(`Out ${String(i).padStart(3, '0')}`, i % 3, 2, 10, 1) // qty 0..2, own out threshold 2 -> out
  for (let i = 0; i < 210; i += 1) insert.run(`Low ${String(i).padStart(3, '0')}`, 3 + (i % 8), 0, 10, 1) // qty 3..10 -> low
  for (let i = 0; i < 40; i += 1) insert.run(`Healthy ${i}`, 50 + i, 0, 10, 1)
  for (let i = 0; i < 5; i += 1) insert.run(`Retired ${i}`, 0, 0, 10, 0) // inactive: never listed
  })
}

// The removed code, restated: one query returning every flagged row (LIMIT 5000), split in JS.
function baselineInventory(config) {
  const lowSql = lowStock.lowStockThresholdSql(config, 'low_stock_threshold')
  const rows = raw.db.prepare(`
    SELECT id, name, stock_quantity,
      COALESCE(out_of_stock_threshold, 0) AS out_threshold,
      ${lowSql} AS low_threshold
    FROM products
    WHERE is_active = 1
      AND (COALESCE(stock_quantity, 0) <= ${lowSql}
           OR COALESCE(stock_quantity, 0) <= COALESCE(out_of_stock_threshold, 0))
    ORDER BY stock_quantity ASC
    LIMIT 5000
  `).all()
  const out = rows.filter((row) => Number(row.stock_quantity || 0) <= Number(row.out_threshold || 0))
  const low = rows.filter((row) => Number(row.stock_quantity || 0) > Number(row.out_threshold || 0))
  return {
    rows: rows.length,
    outCount: out.length,
    lowCount: low.length,
    items: [
      ...out.map((p) => ({ id: `out-${p.id}`, label: p.name, meta: 'No stock' })),
      ...low.map((p) => ({ id: `low-${p.id}`, label: p.name, meta: `Low stock (${Number(p.stock_quantity || 0)})` })),
    ],
  }
}
const pick = (item) => ({ id: item.id, label: item.label, meta: item.meta })

let passed = 0
async function check(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS ${name}`)
}

async function main() {
  seedProducts()
  const config = await lowStock.loadLowStockConfig(env)
  const baseline = baselineInventory(config)

  await check('fixture sanity: the baseline really is a big payload (330 flagged, ties, a raised out threshold)', () => {
    assert.equal(baseline.rows, 330)
    assert.equal(baseline.outCount, 120)
    assert.equal(baseline.lowCount, 210)
  })

  let first
  await check('AFTER: inventory returns 50 rows, the exact count, and the baseline order/summary', async () => {
    first = await summary()
    assert.equal(first.status, 200)
    const inventory = section(first, 'inventory')
    assert.equal(inventory.count, 330, 'count is the true size, not the preview size')
    assert.equal(inventory.items.length, 50)
    assert.equal(inventory.truncated, true)
    assert.equal(inventory.itemsTotal, 330)
    assert.equal(inventory.summary, '120 with no stock - 210 low stock')
    assert.deepEqual(inventory.items.map(pick), baseline.items.slice(0, 50).map(pick), 'the first 50 are the first 50 the old route listed, in order')
    assert.equal(first.json.unreadCount, first.json.sections.reduce((total, entry) => total + entry.count, 0))
  })

  await check('rows and bytes: the inventory statement returns 50 rows instead of 330, and the payload shrinks to a fraction', async () => {
    assert.equal(rowsOf('inventory'), 50, 'rows returned by the inventory statement (baseline: 330)')
    assert.equal(statements('inventory'), 1, 'still one pass over the catalog, not one for the page plus one for the counts')
    // Baseline payload: the old route serialised every flagged item. Rebuild that body size from the same rows.
    const baselineBody = JSON.stringify(baseline.items.map((item) => ({ ...item, tone: 'x', kind: 'inventory_low_stock', pageId: 'inventory', anchor: `product-${item.id}` })))
    assert.ok(first.bytes < baselineBody.length / 3, `summary ${first.bytes} B vs baseline inventory alone ${baselineBody.length} B`)
    assert.ok(first.bytes < 20 * 1024, `summary stays under 20 KB (${first.bytes} B)`)
    console.log(`  measured: inventory statement rows ${rowsOf('inventory')} (baseline ${baseline.rows}); summary body ${first.bytes} B vs baseline inventory items alone ${baselineBody.length} B`)
  })

  await check('the public shape is otherwise unchanged: preferences carry no cache-only fields', () => {
    assert.ok(!('loyaltyPointsEnabled' in first.json.preferences))
    assert.deepEqual(Object.keys(first.json.preferences).sort(), [
      'driveSyncConnected', 'driveSyncEnabled', 'expiryDays', 'expiryEnabled', 'inventoryEnabled', 'loyaltyEnabled', 'loyaltyThreshold',
      'portalEnabled', 'realertMinutes', 'salesEnabled', 'supplierCreditDays', 'supplierCreditEnabled', 'systemEnabled',
    ])
    assert.equal(first.json.unread, first.json.unreadCount)
  })

  await check('a second call is a cache hit: zero inventory, expiry and loyalty statements, identical answer', async () => {
    kvReads = 0
    const again = await summary()
    assert.ok(kvReads <= 7, `each of the six data versions is read once per request, not once per section, plus at most one low-stock memo re-confirmation (${kvReads} KV reads; 9 before the per-request memo)`)
    assert.ok(statements('versions') <= 6, 'and the D1 fallback for a never-bumped version is likewise once each')
    assert.equal(statements('inventory'), 0)
    assert.equal(statements('expiry'), 0)
    assert.equal(statements('loyalty'), 0)
    assert.deepEqual(again.json.sections, first.json.sections)
  })

  const ttlSeconds = load('lib/planTier.ts').getPlanLimits(env).notificationSectionCacheSeconds
  const realNow = Date.now
  const at = (ms) => { Date.now = () => ms }
  const restoreClock = () => { Date.now = realNow }

  await check('a stock change on ANOTHER device is not recomputed by the version bump (up to 5 minutes old, the owner\'s decision) and the as-of time says so', async () => {
    seedStockFixture(raw.db, () => raw.db.prepare("UPDATE products SET stock_quantity = 0 WHERE name = 'Healthy 0'").run())
    await cacheModule.bumpVersion(env, 'stock') // what a sale on another till does
    await cacheModule.bumpVersion(env, 'products')
    const stale = await summary()
    assert.equal(section(stale, 'inventory').count, 330, 'control: still the cached answer after the bumps (a version-keyed entry would have re-read)')
    assert.equal(statements('inventory'), 0, 'no catalog read at all')
    assert.equal(statements('expiry'), 0)
    assert.equal(stale.json.generatedAt, first.json.generatedAt, 'generatedAt is when the data was computed, not when it was served')
    assert.ok(Date.parse(stale.json.generatedAt) < Date.now(), 'and it is not "now"')
  })

  await check('the actor\'s own write: ?fresh=1 recomputes at once, shows the new count and refreshes the entry for everyone', async () => {
    const fresh = await freshSummary()
    assert.equal(statements('inventory'), 1, 'inventory re-ran')
    assert.equal(statements('expiry'), 1, 'so did expiry: one fresh request refreshes every plan-lifetime section')
    assert.equal(statements('loyalty'), 0, 'loyalty keeps its own version-keyed entry')
    assert.equal(section(fresh, 'inventory').count, 331)
    assert.equal(section(fresh, 'inventory').summary, '121 with no stock - 210 low stock')
    assert.ok(Date.parse(fresh.json.generatedAt) >= Date.parse(first.json.generatedAt))
    const other = await summary(STOCK_ONLY)
    assert.equal(statements('inventory'), 0, 'another user is served the refreshed entry')
    assert.equal(section(other, 'inventory').count, 331)
    // The as-of time is the oldest compute time among the sections THIS user was served. The admin also reads the sales and portal sections, which the fresh read
    // did not recompute (their versions did not move), so the admin's as-of is the older one; the inventory-only user reads only sections the fresh read recomputed.
    assert.ok(Date.parse(other.json.generatedAt) >= Date.parse(fresh.json.generatedAt), 'a user served only recomputed sections is never shown an older as-of than the admin')
  })

  await check('B2: ?fresh=1 is bounded by real writes: repeated fresh requests with no write in between compute once, a bump of a version the section reads recomputes, an unrelated bump does not', async () => {
    const base = await freshSummary() // no write since the last fresh above: served from the entry
    assert.equal(statements('inventory'), 0, 'fresh with no write: no catalog read')
    assert.equal(statements('expiry'), 0)
    for (let i = 0; i < 3; i += 1) {
      const again = await freshSummary()
      assert.equal(statements('inventory'), 0, 'repeated fresh ' + (i + 1) + ': still no catalog read')
      assert.equal(statements('expiry'), 0)
      assert.equal(again.json.generatedAt, base.json.generatedAt, 'the as-of time did not move: nothing was recomputed')
      assert.deepEqual(again.json.sections, base.json.sections)
    }
    const items = (query) => call('GET', '/summary/items?section=inventory' + query, ADMIN)
    await items('&fresh=1') // computes the full list once (first time it is asked for)
    await items('&fresh=1')
    assert.equal(statements('inventory'), 0, 'the expanded list is bounded the same way')
    for (const unrelated of ['settings', 'sales', 'returns', 'customers']) {
      await cacheModule.bumpVersion(env, unrelated)
      await freshSummary()
      assert.equal(statements('inventory'), 0, unrelated + ' bump: not a version the bell sections read')
    }
    // A real write: rows change, the writer bumps its version, the next fresh request recomputes (once) and shows it.
    const healthyBefore = raw.db.prepare("SELECT stock_quantity AS q FROM products WHERE name = 'Healthy 1'").get().q
    seedStockFixture(raw.db, () => raw.db.prepare("UPDATE products SET stock_quantity = 0 WHERE name = 'Healthy 1'").run())
    await cacheModule.bumpVersion(env, 'stock')
    const moved = await freshSummary()
    assert.equal(statements('inventory'), 1, 'a stock bump: recomputed')
    assert.equal(section(moved, 'inventory').count, section(base, 'inventory').count + 1)
    await freshSummary()
    assert.equal(statements('inventory'), 0, 'and the request after that is served from the refreshed entry')
    const listed = await items('&fresh=1')
    assert.equal(statements('inventory'), 1, 'the expanded list read its own versions: one recompute after the bump')
    assert.equal(listed.json.count, section(moved, 'inventory').count)
    await items('&fresh=1')
    assert.equal(statements('inventory'), 0)
    // A product edit bumps 'products': expiry (which reads products) recomputes too.
    await cacheModule.bumpVersion(env, 'products')
    await freshSummary()
    assert.equal(statements('expiry'), 1, 'a products bump re-runs expiry')
    seedStockFixture(raw.db, () => raw.db.prepare("UPDATE products SET stock_quantity = ? WHERE name = 'Healthy 1'").run(healthyBefore)) // leave the fixture as it was
    await ownWriteFresh()
    await items('&fresh=1') // the expanded list's own entry is refreshed too
  })

  await check('the lifetime is the plan\'s, not a literal: just inside it is a hit, at it is a recompute, and the as-of time is the oldest section', async () => {
    const t0 = Date.parse((await ownWriteFresh()).json.generatedAt)
    // t0 is the OLDEST section's compute time (the sales, portal and imports sections are plan-lifetime sections too and a fresh read leaves them alone when their version did not move),
    // so an entry computed after it is younger by however long the read took. The expiry instant is measured from the real clock after that read, or a slow machine
    // lands "past the lifetime" before the younger entry has expired (the one-off red this assertion showed under load).
    const tAfterRead = Date.now()
    try {
      at(t0 + ttlSeconds * 1000 - 1000)
      const inside = await summary()
      assert.equal(statements('inventory'), 0, `inside ${ttlSeconds} s: served from the cache`)
      assert.equal(Date.parse(inside.json.generatedAt), t0, 'as of the compute time')
      at(tAfterRead + ttlSeconds * 1000 + 1000)
      const expired = await summary()
      assert.equal(statements('inventory'), 1, `past ${ttlSeconds} s: recomputed`)
      assert.equal(Date.parse(expired.json.generatedAt), tAfterRead + ttlSeconds * 1000 + 1000)
    } finally { restoreClock() }
    await ownWriteFresh() // the entries written at the faked later time must not outlive the fake clock
    console.log(`  measured ${env.PLAN_TIER}: bell lifetime ${ttlSeconds} s`)
  })

  await check('B8: a write that lands DURING the producer on the miss path is shown by the next fresh read (versions are read BEFORE the producer)', async () => {
    // Cold entries: the next plain read is the miss path. A writer bumps its versions while the inventory producer is running.
    cacheStore.clear()
    duringInventoryProducer = async () => { await cacheModule.bumpVersion(env, 'products'); await cacheModule.bumpVersion(env, 'stock') }
    await summary()
    assert.equal(duringInventoryProducer, null, 'the write really landed inside the producer')
    assert.equal(statements('inventory'), 1, 'the miss computed once')
    // No further write. The stored entry was computed under the OLD versions, so the fresh read must recompute. A build that reads
    // versions after the producer stamps the entry with the NEW versions and serves the half-old answer here (mutant MB1).
    await freshSummary()
    assert.equal(statements('inventory'), 1, 'the fresh read recomputed because the entry predates the version bump')
    await freshSummary()
    assert.equal(statements('inventory'), 0, 'and the recompute is then current: a repeat fresh read is served')
  })

  await check("a settings save no longer re-walks the catalog by itself, but a changed low-stock config or expiry window is a different entry at once", async () => {
    await cacheModule.bumpVersion(env, 'settings')
    await summary()
    assert.equal(statements('inventory'), 0)
    assert.equal(statements('expiry'), 0)
  })

  await check('supplier credit is answered from the cache between writes: a second call reads no lots, a lot or product change re-reads them', async () => {
    seedStockFixture(raw.db, () => {
      const productId = raw.db.prepare("SELECT id FROM products WHERE name = 'Healthy 0'").get().id
      raw.db.prepare(`INSERT INTO product_batches (variant_product_id, batch_key, lot_code, received_at, is_active, supplier_name, payment_status, credit_due_date, unit_cost_usd, received_cost_usd, received_quantity)
        VALUES (?, 'sc1', 'SC1', '2026-09-01', 1, 'Bong Long', 'credit', date('now', '-3 day'), 5, 25, 5)`).run(productId)
    })
    const cold = await ownWriteFresh()
    assert.equal(statements('supplier_credit'), 1, 'first call reads the lots once')
    assert.equal(section(cold, 'supplier_credit').count, 1)
    const warm = await summary()
    assert.equal(statements('supplier_credit'), 0, 'second call: zero lot statements (was one full lot scan every refresh)')
    assert.deepEqual(section(warm, 'supplier_credit'), section(cold, 'supplier_credit'))
    seedStockFixture(raw.db, () => raw.db.prepare("UPDATE product_batches SET payment_status = 'paid', credit_due_date = NULL WHERE lot_code = 'SC1'").run())
    assert.equal(section(await summary(), 'supplier_credit').count, 1, 'control: not visible before the fresh request -- the cache is real')
    await cacheModule.bumpVersion(env, 'products') // what PATCH /api/batches/:id does for the other devices: no recompute any more
    assert.equal(section(await summary(), 'supplier_credit').count, 1, 'a bump alone does not re-read the lots')
    const paid = await freshSummary() // the actor who marked it paid
    assert.equal(statements('supplier_credit'), 1, 'the fresh request re-read the lots')
    assert.equal(section(paid, 'supplier_credit'), undefined, 'marking the lot paid clears the reminder')
    seedStockFixture(raw.db, () => raw.db.prepare("UPDATE product_batches SET payment_status = 'credit', credit_due_date = date('now', '-3 day') WHERE lot_code = 'SC1'").run())
    assert.equal(section(await ownWriteFresh(), 'supplier_credit').count, 1)
    assert.equal(section(await summary(CASHIER), 'supplier_credit'), undefined, 'the cache never serves it to a non-admin')
  })

  // Since 6.0.888 the loyalty section costs nothing while the programme is off, so these two cases switch it on.
  await check("a sale/return/customer edit re-runs loyalty only (and does not touch inventory)", async () => {
    seedStockFixture(raw.db, () => raw.db.prepare("INSERT INTO settings (key, value) VALUES ('loyalty_points_enabled', 'true') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run())
    await cacheModule.bumpVersion(env, 'settings')
    await summary()
    for (const namespace of ['sales', 'returns', 'customers']) {
      await cacheModule.bumpVersion(env, namespace)
      await summary()
      assert.ok(statements('loyalty') >= 1, `${namespace} bump re-ran loyalty`)
      assert.equal(statements('inventory'), 0, `${namespace} bump left inventory cached`)
    }
  })

  await check("a settings save re-runs loyalty (version-keyed); the plan-lifetime sections key on their inputs", async () => {
    await cacheModule.bumpVersion(env, 'settings')
    await summary()
    assert.equal(statements('inventory'), 0)
    assert.equal(statements('expiry'), 0)
    assert.ok(statements('loyalty') >= 1)
    seedStockFixture(raw.db, () => raw.db.prepare("INSERT INTO settings (key, value) VALUES ('loyalty_points_enabled', 'false') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run())
    await cacheModule.bumpVersion(env, 'settings')
    await summary()
  })

  await check('changing the low-stock config changes the answer at once -- the config is part of the cache key, no bump needed', async () => {
    seedStockFixture(raw.db, () => raw.db.prepare("INSERT INTO settings (key, value) VALUES ('low_stock_alert_enabled', 'false') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run())
    lowStock.invalidateLowStockConfigMemo() // what the Settings POST does in this isolate
    const off = await summary()
    const inventory = section(off, 'inventory')
    assert.equal(statements('inventory'), 1, 'a different config is a different cache entry')
    assert.equal(inventory.count, 121 + 0, 'alerts off: only out-of-stock rows remain (the OR keeps them)')
    assert.equal(inventory.summary, '121 with no stock')
    seedStockFixture(raw.db, () => raw.db.prepare("DELETE FROM settings WHERE key = 'low_stock_alert_enabled'").run())
    lowStock.invalidateLowStockConfigMemo()
    assert.equal(section(await summary(), 'inventory').count, 331, 'switching back returns the earlier numbers')
  })

  await check('users never see each other\'s sections through the shared cache', async () => {
    await summary(ADMIN) // warm every cached section as an administrator
    const cashier = await summary(CASHIER)
    assert.equal(section(cashier, 'inventory'), undefined, 'a cashier without inventory access gets no inventory section')
    assert.equal(section(cashier, 'expiry'), undefined)
    assert.equal(section(cashier, 'loyalty'), undefined)
    const stockOnly = await summary(STOCK_ONLY)
    assert.equal(section(stockOnly, 'inventory').count, 331)
    assert.equal(section(stockOnly, 'supplier_credit'), undefined, 'supplier credit stays admin-only')
    assert.equal(section(stockOnly, 'security'), undefined)
  })

  await check('the sales section follows the sales READ rule: view-only sees it, a full user with sales:view off does not', async () => {
    seedStockFixture(raw.db, () => raw.db.prepare("INSERT INTO sales (receipt_number, total_usd, sale_status) VALUES ('R-1', 12.5, 'awaiting_payment')").run())
    // The sales section is a plan-lifetime section now (6.0.x, the bell's 5 minutes): a sale's bump plus one fresh read shows the new row; every later plain read serves that entry.
    await cacheModule.bumpVersion(env, 'sales')
    await freshSummary(ADMIN)
    const viewOnly = { id: 4, username: 'viewer', name: 'Viewer', role_code: 'staff', permissions: JSON.stringify({ sales: 'view' }) }
    const fullButHidden = { id: 5, username: 'hidden', name: 'Hidden', role_code: 'staff', permissions: JSON.stringify({ sales: true, 'sales:view': false }) }
    const full = { id: 6, username: 'full', name: 'Full', role_code: 'staff', permissions: JSON.stringify({ sales: true }) }
    assert.equal(section(await summary(ADMIN), 'sales').count, 1, 'control: an administrator sees the row')
    assert.equal(section(await summary(full), 'sales').count, 1, 'a full sales user sees it')
    assert.equal(section(await summary(viewOnly), 'sales').count, 1, 'a view-only user sees it (hasPermission would have hidden it)')
    assert.equal(section(await summary(fullButHidden), 'sales'), undefined, 'sales:view switched off hides it (hasPermission would have shown it)')
    assert.equal(JSON.stringify(await summary(fullButHidden)).includes('R-1'), false, 'and the receipt number is nowhere in the body')
  })

  // 0263 (6.0.890): a delivery order is Completed (or Not Paid) with the delivery_pending tag, not the retired word.
  await check('the delivery queue reads the delivery tag: a tagged sale is listed, a cancelled one is not', async () => {
    seedStockFixture(raw.db, () => raw.db.exec(`INSERT INTO sales (receipt_number, total_usd, sale_status, delivery_pending) VALUES
      ('R-D1', 9, 'completed', 1), ('R-D2', 9, 'cancelled', 1), ('R-D3', 9, 'completed', 0)`))
    await cacheModule.bumpVersion(env, 'sales')
    await freshSummary(ADMIN)
    const ids = (section(await summary(ADMIN), 'sales').items || []).map((item) => item.label)
    assert.ok(ids.includes('R-D1'), `a Completed sale with the delivery tag is in the delivery queue (${ids})`)
    assert.ok(!ids.includes('R-D2') && !ids.includes('R-D3'), 'a cancelled tagged sale and an untagged sale are not')
  })

  // Lead decision, 21 Nov: a write names the bell sections it can resolve and the acting device re-reads only those (`?fresh=sales`), not the catalog.
  await check('fresh=<sections> re-reads only the named sections: a resolved sale leaves the acting admin\'s bell without a catalog walk, another user\'s plain read may still list it', async () => {
    const labels = (body) => (section(body, 'sales')?.items || []).map((item) => item.label)
    seedStockFixture(raw.db, () => raw.db.exec("INSERT INTO sales (receipt_number, total_usd, sale_status) VALUES ('R-S1', 7, 'awaiting_payment'), ('R-S2', 7, 'awaiting_payment'), ('R-S3', 7, 'awaiting_payment')"))
    await cacheModule.bumpVersion(env, 'sales')
    await freshSummary(ADMIN)
    assert.ok(labels(await summary(ADMIN)).includes('R-S1'), 'setup: the Not Paid sale is in the bell')
    // the status route settles it: it moves the sales and stock versions before it answers
    seedStockFixture(raw.db, () => raw.db.exec("UPDATE sales SET sale_status = 'completed' WHERE receipt_number = 'R-S1'"))
    await cacheModule.bumpVersion(env, 'sales'); await cacheModule.bumpVersion(env, 'stock')
    const scoped = await summary(ADMIN, '?fresh=sales')
    assert.ok(!labels(scoped).includes('R-S1'), 'the acting admin\'s ?fresh=sales read no longer lists the settled sale')
    assert.equal(statements('sales'), 2, 'the sales section recomputed (its two statements)')
    for (const name of ['inventory', 'expiry', 'supplier_credit']) assert.equal(statements(name), 0, `${name} is not run by a ?fresh=sales read`)
    const scopedRows = ledger.reduce((sum, entry) => sum + entry.rows, 0)
    assert.ok(labels(await summary(CASHIER)).length > 0 && !labels(await summary(CASHIER)).includes('R-S1'), 'a plain read after it is served the refreshed entry')
    // the same write again, answered by ?fresh=1: the stock version moved too, so the catalog sections recompute as well
    seedStockFixture(raw.db, () => raw.db.exec("UPDATE sales SET sale_status = 'completed' WHERE receipt_number = 'R-S2'"))
    await cacheModule.bumpVersion(env, 'sales'); await cacheModule.bumpVersion(env, 'stock')
    const everything = await freshSummary(ADMIN)
    assert.ok(!labels(everything).includes('R-S2'))
    assert.equal(statements('inventory'), 1, '?fresh=1 re-walks the catalog after the same write')
    const everythingRows = ledger.reduce((sum, entry) => sum + entry.rows, 0)
    assert.ok(scopedRows < everythingRows, `?fresh=sales read fewer rows than ?fresh=1 (${scopedRows} vs ${everythingRows})`)
    console.log(`  rows read after the same write: ?fresh=sales ${scopedRows} (the sales section only), ?fresh=1 ${everythingRows}`)
    // another user's plain read, before any fresh read: still the old entry
    seedStockFixture(raw.db, () => raw.db.exec("UPDATE sales SET sale_status = 'completed' WHERE receipt_number = 'R-S3'"))
    await cacheModule.bumpVersion(env, 'sales')
    assert.ok(labels(await summary(CASHIER)).includes('R-S3'), 'a plain read by another user may still list it (the 5-minute rule)')
    // unknown names are ignored and an empty or unknown-only list is a plain read
    for (const query of ['?fresh=nope', '?fresh=', '?fresh=,', '?fresh=1x']) {
      const plain = await summary(ADMIN, query)
      assert.equal(plain.status, 200, query)
      assert.ok(labels(plain).includes('R-S3'), `${query} is a plain read`)
      assert.equal(ledger.filter((entry) => ['sales', 'inventory', 'expiry', 'supplier_credit'].includes(entry.category)).length, 0, `${query} runs no producer`)
    }
    const mixed = await summary(ADMIN, '?fresh=nope,sales')
    assert.equal(mixed.status, 200)
    assert.ok(!labels(mixed).includes('R-S3'), 'an unknown name beside a known one is ignored')
    assert.equal(statements('inventory'), 0)
    assert.equal(typeof mixed.json.generatedAt, 'string', 'every real answer carries generatedAt')
  })

  await check('M1: a named fresh section that has not moved is not recomputed (a second ?fresh=sales with no write in between runs no sales statements)', async () => {
    await cacheModule.bumpVersion(env, 'sales')
    await summary(ADMIN, '?fresh=sales')
    assert.equal(statements('sales'), 2, 'control: the first named read after a bump recomputes the sales section')
    for (let i = 0; i < 3; i += 1) {
      await summary(ADMIN, '?fresh=sales')
      assert.equal(statements('sales'), 0, 'repeat ' + (i + 1) + ': no write since, so no sales statements')
    }
  })

  await check('the answer carries sectionLifetimeSeconds from the plan limit on Free and on Paid, and generatedAt and sections are unchanged by it', async () => {
    const savedTier = env.PLAN_TIER
    try {
      const planTier = planTierWithSentinels
      const limits = planTier.getPlanLimits
      // The real limits first, then a distinct sentinel per tier, so a literal in the Worker fails whatever the two real values are.
      const sentinels = { free: 17, paid: 23 }
      try {
        for (const tier of ['free', 'paid']) {
          for (const sentinel of [null, sentinels[tier]]) {
            planSentinels = sentinel === null ? {} : { [tier]: sentinel }
            env.PLAN_TIER = tier
            planTier.__resetPlanTierCacheForTests()
            const body = await summary(ADMIN)
            assert.equal(body.status, 200)
            assert.equal(body.json.sectionLifetimeSeconds, limits(env).notificationSectionCacheSeconds, tier + ': the field is the plan limit')
            if (sentinel !== null) assert.equal(body.json.sectionLifetimeSeconds, sentinel, tier + ': it follows the limit, not a constant')
            assert.ok(Number.isFinite(body.json.sectionLifetimeSeconds) && body.json.sectionLifetimeSeconds > 0, tier + ': a positive number')
            assert.equal(typeof body.json.generatedAt, 'string')
            assert.ok(Array.isArray(body.json.sections))
          }
        }
      } finally {
        planSentinels = {}
      }
    } finally { env.PLAN_TIER = savedTier; load('lib/planTier.ts').__resetPlanTierCacheForTests() }
  })

  await check('F2: the imports section is filtered by the reader\'s permission AFTER the shared cache entry', async () => {
    seedStockFixture(raw.db, () => raw.db.exec(`INSERT INTO import_jobs (id, type, status, phase, warning_count, finished_at) VALUES
      ('imp-c1', 'customers', 'completed', 'done', 2, datetime('now')), ('imp-p1', 'products', 'completed', 'done', 3, datetime('now'))`))
    await cacheModule.bumpVersion(env, 'products')
    await freshSummary(ADMIN)
    const kinds = (body) => (section(body, 'imports')?.items || []).map((item) => item.label)
    const productsUser = { id: 11, username: 'prod', name: 'Prod', role_code: 'staff', permissions: JSON.stringify({ products: true }) }
    const contactsUser = { id: 12, username: 'cont', name: 'Cont', role_code: 'staff', permissions: JSON.stringify({ contacts: true }) }
    assert.deepEqual(kinds(await summary(ADMIN)).sort(), ['Customer import', 'Product import'], 'control: the admin sees both jobs')
    assert.deepEqual(kinds(await summary(productsUser)), ['Product import'], 'a products-only user sees only the products job')
    assert.deepEqual(kinds(await summary(contactsUser)), ['Customer import'], 'a contacts-only user sees only the customers job')
    assert.deepEqual(kinds(await summary(productsUser)), ['Product import'], 'and again after the other user warmed nothing new')
  })

  await check('GET /summary/items returns the whole inventory list for "show all", gated like the section', async () => {
    const all = await call('GET', '/summary/items?section=inventory', ADMIN)
    assert.equal(all.status, 200)
    assert.equal(all.json.count, 331)
    assert.equal(all.json.items.length, 331, 'nothing is lost: every flagged product is reachable')
    const baselineNow = baselineInventory(await lowStock.loadLowStockConfig(env))
    assert.deepEqual(all.json.items.map((item) => item.id), baselineNow.items.map((item) => item.id), 'same order as the old full list')
    assert.equal((await call('GET', '/summary/items?section=inventory', CASHIER)).status, 403)
    assert.equal((await call('GET', '/summary/items?section=sales', ADMIN)).status, 404)
    const cached = await call('GET', '/summary/items?section=inventory', ADMIN)
    assert.equal(statements('inventory'), 0, 'the expanded list is cached too')
    assert.equal(cached.json.items.length, 331)
  })

  await check('GET /summary/items returns the whole expiry list too: 5,000 at most, not the preview, for the right to see products', async () => {
    const day = (offset) => new Date(Date.now() + 7 * 3600000 + offset * 86400000).toISOString().slice(0, 10)
    const PRODUCTS_ONLY = { id: 4, username: 'shelf', name: 'Shelf', role_code: 'staff', permissions: JSON.stringify({ products: true }) }
    seedStockFixture(raw.db, () => { for (let index = 0; index < 60; index += 1) raw.db.prepare('INSERT INTO products (name, stock_quantity, out_of_stock_threshold, low_stock_threshold, is_active, expiry_date) VALUES (?, 500, 0, 10, 1, ?)').run(`Dated ${index}`, day(index - 55)) ; raw.db.prepare('INSERT INTO products (name, stock_quantity, out_of_stock_threshold, low_stock_threshold, is_active, expiry_date) VALUES (?, 500, 0, 10, 1, ?)').run('Dated by hand', '31/12/2026') })
    const preview = section(await ownWriteFresh(), 'expiry')
    assert.deepEqual([preview.count, preview.items.length, preview.truncated], [61, 50, true])
    assert.equal(preview.summary, '55 expired - 5 expiring within 30 days - 1 date to check')
    assert.deepEqual(preview.summaryParams, { expiredCount: 55, expiringCount: 5, unreadableCount: 1, days: 30 })
    const all = await call('GET', '/summary/items?section=expiry', ADMIN)
    assert.deepEqual([all.status, all.json.id, all.json.count, all.json.items.length], [200, 'expiry', 61, 61])
    assert.deepEqual(all.json.items.slice(0, 50), preview.items, 'the preview is its beginning')
    assert.deepEqual([...new Set(all.json.items.map((item) => item.kind))], ['product_expired', 'product_expiring', 'product_expiry_check'])
    const check = all.json.items.find((item) => item.kind === 'product_expiry_check')
    assert.deepEqual([check.label, check.meta, check.metaKey, check.metaParams, check.tone], ['Dated by hand', 'Check this date: 31/12/2026', 'notification_product_expiry_check', { text: '31/12/2026' }, 'warning'])
    assert.equal((await call('GET', '/summary/items?section=expiry', PRODUCTS_ONLY)).status, 200)
    for (const user of [CASHIER, STOCK_ONLY]) assert.equal((await call('GET', '/summary/items?section=expiry', user)).status, 403)
    seedStockFixture(raw.db, () => raw.db.exec("UPDATE products SET expiry_date = NULL WHERE name LIKE 'Dated %'"))

    // The product says in 5 days, its only received date says in 400: to be checked, and the date reads as everywhere else in the app.
    seedStockFixture(raw.db, () => {
      const { id } = raw.db.prepare("SELECT id FROM products WHERE name = 'Dated by hand'").get()
      raw.db.prepare("UPDATE products SET expiry_date = NULL WHERE name LIKE 'Dated %'").run()
      raw.db.prepare('UPDATE products SET expiry_date = ? WHERE id = ?').run(day(5), id)
      const lot = raw.db.prepare("INSERT INTO product_batches (variant_product_id, batch_key, received_at, expiry_date, is_active) VALUES (?, 'far', '2026-10-01', ?, 1)").run(id, day(400)).lastInsertRowid
      raw.db.prepare('INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (?, 1, 500)').run(lot)
    })
    const corrected = section(await ownWriteFresh(), 'expiry').items.find((item) => item.label === 'Dated by hand')
    assert.deepEqual([corrected.kind, corrected.metaParams.text], ['product_expiry_check', day(5).split('-').reverse().join('/')])
    seedStockFixture(raw.db, () => raw.db.exec("UPDATE products SET expiry_date = NULL WHERE name LIKE 'Dated %'; DELETE FROM branch_batch_stock WHERE batch_id IN (SELECT id FROM product_batches WHERE batch_key = 'far'); DELETE FROM product_batches WHERE batch_key = 'far'"))
  })

  await check('a small shop is unchanged: under 50 flagged products there is no preview marker and every item is present', async () => {
    seedStockFixture(raw.db, () => raw.db.prepare("UPDATE products SET stock_quantity = 500 WHERE is_active=1 AND name NOT IN ('Out 000', 'Low 000', 'Low 001')").run())
    const small = await ownWriteFresh()
    const inventory = section(small, 'inventory')
    assert.equal(inventory.items.length, inventory.count)
    assert.equal(inventory.truncated, undefined)
    assert.equal(inventory.itemsTotal, undefined)
  })

  await check('no Cache API (unit harness) behaves as the uncached route did: every call runs the statements', async () => {
    const saved = globalThis.caches
    delete globalThis.caches
    try {
      await summary()
      await summary()
      assert.equal(statements('inventory'), 1)
    } finally {
      globalThis.caches = saved
    }
  })

  // ---- the expiry statement uses migration 0228's index and must list exactly what a full scan lists ------
  await check('expiry: the index-assisted statement lists exactly what a full scan over the shop days lists, boundaries and a legacy inactive-with-stock row included', async () => {
    const visible = load('lib/productStockGuard.ts').stockVisibleProductSql()
    const day = (offset) => new Date(Date.now() + 7 * 3600000 + offset * 86400000).toISOString().slice(0, 10)
    // A product that is inactive but still holds stock cannot be written any more (migration 0242), but production
    // holds such legacy rows and the old rule listed them. Seed one by lifting the guard for this one statement.
    seedStockFixture(raw.db, () => {
      const insert = raw.db.prepare('INSERT INTO products (name, stock_quantity, out_of_stock_threshold, low_stock_threshold, is_active, expiry_date) VALUES (?, ?, 0, 10, ?, ?)')
      insert.run('Exp past', 20, 1, '2020-01-01')
      insert.run('Exp edge in', 20, 1, day(30))
      insert.run('Exp edge out', 20, 1, day(32))
      insert.run('Exp timed in', 20, 1, day(29) + ' 23:30:00')
      insert.run('Exp timed out', 20, 1, day(30) + ' 23:59:00')
      insert.run('Exp blank', 20, 1, '   ')
      insert.run('Exp junk', 20, 1, 'not a date')
      insert.run('Exp retired empty', 0, 0, '2020-03-03')
      insert.run('Exp null empty', 0, null, '2020-05-05')
      insert.run('Exp legacy stocked', 5, 1, '2020-02-02')
      insert.run('Exp legacy null stocked', 5, 1, '2020-02-03')
      // is_active has no CHECK, so every storable value is covered: 2 (above 1), a fraction and a negative (below 1), text, and an EMPTY one of each kind.
      for (const [name, value, stocked] of [['Exp legacy two', 2, 5], ['Exp legacy half', 0.5, 5], ['Exp legacy neg', -1, 5], ['Exp legacy text', 'x', 5], ['Exp empty two', 2, 0]]) {
        insert.run(name, stocked, 1, '2020-02-0' + (4 + [...'abcde'].length % 3))
      }
      const triggers = raw.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('product_deactivate_stock_0242', 'product_cache_stock_0242')").all()
      for (const trigger of triggers) raw.db.exec(`DROP TRIGGER ${trigger.name}`)
      raw.db.prepare("UPDATE products SET is_active = 0 WHERE name = 'Exp legacy stocked'").run()
      raw.db.prepare("UPDATE products SET is_active = NULL WHERE name = 'Exp legacy null stocked'").run()
      for (const [name, value] of [['Exp legacy two', 2], ['Exp legacy half', 0.5], ['Exp legacy neg', -1], ['Exp legacy text', 'x'], ['Exp empty two', 2]]) {
        if (name === 'Exp empty two') raw.db.prepare('UPDATE products SET stock_quantity = 0 WHERE name = ?').run(name)
        raw.db.prepare('UPDATE products SET is_active = ? WHERE name = ?').run(value, name)
      }
      for (const trigger of triggers) raw.db.exec(trigger.sql)
    })
    const fullScan = (days) => raw.db.prepare(`SELECT id FROM products p
      WHERE ${visible} AND date(expiry_date) <= date('now', '+7 hours', '+' || @days || ' day')
      ORDER BY date(expiry_date) ASC, name ASC, id ASC LIMIT 50`).all({ days }).map((row) => row.id)
    for (const days of [0, 7, 30, 90]) {
      seedStockFixture(raw.db, () => raw.db.prepare("INSERT INTO settings (key, value) VALUES ('notifications_expiry_days', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(days)))
      await cacheModule.bumpVersion(env, 'settings')
      const items = section(await ownWriteFresh(), 'expiry')?.items || []
      const listed = items.filter((item) => item.kind !== 'product_expiry_check').map((item) => Number(item.id.replace('expiry-', '')))
      assert.deepEqual(items.filter((item) => item.kind === 'product_expiry_check').map((item) => [item.label, item.meta]), [['Exp junk', 'Check this date: not a date']], 'a text that is no date is shown to be checked, an empty one is not')
      assert.deepEqual(listed, fullScan(days), `days=${days}: same rows in the same order`)
    }
    const names = (section(await ownWriteFresh(), 'expiry')?.items || []).map((item) => item.label)
    assert.ok(names.includes('Exp past') && names.includes('Exp legacy stocked') && names.includes('Exp legacy null stocked'), 'the legacy inactive rows with stock are listed: ' + names.join(','))
    for (const name of ['Exp legacy two', 'Exp legacy half', 'Exp legacy neg', 'Exp legacy text']) assert.ok(names.includes(name), `${name}: any is_active other than 1, holding stock, is visible exactly as the old rule said: ` + names.join(','))
    assert.ok(!names.includes('Exp empty two'), 'an empty product with is_active 2 is not')
    assert.ok(!names.includes('Exp retired empty') && !names.includes('Exp null empty'), 'empty inactive rows are not')
    const plan = raw.db.prepare("EXPLAIN QUERY PLAN SELECT id FROM products p WHERE p.is_active = 1 AND expiry_date IS NOT NULL AND date(expiry_date) <= date('now', '+30 day')").all().map((row) => row.detail).join(' | ')
    assert.match(plan, /idx_products_active_expiry_day/, plan)
  })


  const failures = []
  const loyaltyCheck = async (name, fn) => {
    try { await check(name, fn) } catch (error) { failures.push(name); console.error(`FAIL ${name}: ${error.message}`) }
  }
  const setting = (key, value) => seedStockFixture(raw.db, () => raw.db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value)))
  const resetLoyaltyCache = () => cacheModule.bumpVersion(env, 'customers')
  const loyalty = async (user = ADMIN) => section(await summary(user), 'loyalty')
  const pointsOf = (value, id) => Number(value?.items.find(item => item.id === `loyalty-${id}`)?.meta.split(' ')[0])
  setting('loyalty_points_enabled', 'true')
  setting('notifications_loyalty_threshold', 100)
  await cacheModule.bumpVersion(env, 'settings')
  for (let id = 5101; id <= 5109; id += 1) seedStockFixture(raw.db, () => raw.db.prepare('INSERT INTO customers(id,name) VALUES (?,?)').run(id, `Loyalty customer ${id}`))
  seedStockFixture(raw.db, () => raw.db.exec(`
    INSERT INTO loyalty_point_adjustments(customer_id,points) VALUES (5101,125),(5102,900);
    UPDATE loyalty_point_adjustments SET voided_at='2026-01-01' WHERE customer_id=5102;
    INSERT INTO customer_share_submissions(id,customer_id,status,reward_points,reward_points_voided_at,loyalty_eligible)
      VALUES (5103,5103,'approved',150,NULL,1),(5104,5104,'pending',1000,NULL,1),(5105,5105,'approved',1000,'2026-01-01',1),
        (5108,5108,'approved',1000,NULL,0),(5100,5109,'approved',1000,NULL,1);
    UPDATE system_flags SET value=json_set(value,'$.submissions',5100) WHERE key='loyalty_points_reset';
  `))
  await resetLoyaltyCache()
  await loyaltyCheck('loyalty includes manual and reward-only customers, excluding voided, pending, ineligible and pre-reset awards', async () => {
    const value = await loyalty()
    assert.equal(value?.count, 2)
    assert.equal(pointsOf(value, 5101), 125)
    assert.equal(pointsOf(value, 5103), 150)
    assert.ok(!value.items.some(item => ['loyalty-5102', 'loyalty-5104', 'loyalty-5105', 'loyalty-5108', 'loyalty-5109'].includes(item.id)))
    assert.equal(raw.db.prepare('SELECT loyalty_eligible FROM customer_share_submissions WHERE id=5108').get().loyalty_eligible, 0)
    assert.equal(raw.db.prepare("SELECT json_extract(value,'$.submissions') AS checkpoint FROM system_flags WHERE key='loyalty_points_reset'").get().checkpoint, 5100)
  })

  seedStockFixture(raw.db, () => raw.db.exec(`
    INSERT INTO sales(receipt_number,customer_id,sale_status,total_usd,total_khr,membership_points_redeemed,loyalty_accrual) VALUES
      ('LOY-PAID',5106,'completed',80,320000,0,1),
      ('LOY-NP',5106,'awaiting_payment',900,900000,25,1),
      ('LOY-NONACCRUAL',5106,'completed',700,700000,5,0),
      ('LOY-CANCELLED',5106,'cancelled',800,800000,500,1);
    INSERT INTO returns(return_number,customer_id,status,return_scope,total_refund_usd,total_refund_khr) VALUES
      ('LOY-RETURN',5106,'completed','customer',10,40000),
      ('LOY-SUPPLIER',5106,'completed','supplier',700,700000),
      ('LOY-VOIDRETURN',5106,'cancelled','customer',700,700000);
    INSERT INTO loyalty_point_adjustments(customer_id,points) VALUES (5106,20.126);
    INSERT INTO customer_share_submissions(customer_id,status,reward_points,loyalty_eligible) VALUES (5106,'approved',5,1);
  `))
  setting('customer_portal_points_basis', 'usd')
  setting('customer_portal_points_per_usd', 2)
  await cacheModule.bumpVersion(env, 'settings')
  await loyaltyCheck('loyalty uses the configured USD rate and all eligible ledger terms with final rounding', async () => {
    assert.equal(pointsOf(await loyalty(), 5106), 135.13)
  })
  setting('customer_portal_points_basis', 'khr')
  setting('customer_portal_points_per_khr', 0.001)
  await cacheModule.bumpVersion(env, 'settings')
  await loyaltyCheck('loyalty uses configured KHR rather than USD, excluding supplier and cancelled returns', async () => {
    assert.equal(pointsOf(await loyalty(), 5106), 275.13)
  })
  seedStockFixture(raw.db, () => raw.db.prepare("DELETE FROM settings WHERE key='customer_portal_points_per_khr'").run())
  setting('exchange_rate', 4000)
  setting('customer_portal_points_per_usd', 4)
  await cacheModule.bumpVersion(env, 'settings')
  await loyaltyCheck('loyalty derives the missing KHR rate from the same exchange-rate configuration as checkout', async () => {
    assert.equal(pointsOf(await loyalty(), 5106), 275.13)
  })
  setting('notifications_loyalty_threshold', 1)
  setting('customer_portal_points_basis', 'usd')
  setting('customer_portal_points_per_usd', 0)
  await cacheModule.bumpVersion(env, 'settings')
  await loyaltyCheck('zero earning rates do not resurrect spent points and negative balances stay below the threshold', async () => {
    const value = await loyalty()
    assert.equal(pointsOf(value, 5101), 125)
    assert.ok(!value.items.some(item => item.id === 'loyalty-5106'))
  })
  await loyaltyCheck('loyalty read permission is checked even when an administrator warmed the shared cache', async () => {
    await loyalty()
    const viewer = { id: 8, role_code: 'staff', permissions: JSON.stringify({ contacts: 'review' }) }
    const hidden = { id: 9, role_code: 'staff', permissions: JSON.stringify({ contacts: true, 'contacts:view': false, 'contacts:add': false, 'contacts:edit': false }) }
    const writer = { id: 10, role_code: 'staff', permissions: JSON.stringify({ contacts: true, 'contacts:view': false }) }
    assert.equal(pointsOf(await loyalty(viewer), 5101), 125)
    assert.equal(await loyalty(hidden), undefined)
    assert.equal(pointsOf(await loyalty(writer), 5101), 125, 'the existing Add/Edit implies View ruling still applies')
  })
  setting('loyalty_points_enabled', 'false')
  await cacheModule.bumpVersion(env, 'settings')
  await loyaltyCheck('the disabled programme does not emit loyalty prompts', async () => assert.equal(await loyalty(), undefined))
  setting('loyalty_points_enabled', 'true')
  await cacheModule.bumpVersion(env, 'settings')

  await loyaltyCheck('an actual share review immediately invalidates loyalty cache, and a denied review cannot award points', async () => {
    const portal = load('routes/portal.ts').default
    const review = async (user, status, reward_points) => {
      currentUser = user
      const response = await portal.request('http://local/submissions/5104/review', {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status, reward_points }),
      }, env, executionCtx)
      await Promise.all(pending.splice(0))
      return response.status
    }
    const before = await loyalty()
    assert.ok(!before.items.some(item => item.id === 'loyalty-5104'))
    assert.equal(await review(CASHIER, 'approved', 600), 403)
    assert.equal(raw.db.prepare('SELECT status FROM customer_share_submissions WHERE id=5104').get().status, 'pending')
    assert.equal(await review(ADMIN, 'approved', 600), 200)
    assert.equal(pointsOf(await loyalty(), 5104), 600, 'the cached pre-review section must turn over immediately')
    assert.equal(await review(ADMIN, 'rejected', 600), 200)
    assert.ok(!(await loyalty()).items.some(item => item.id === 'loyalty-5104'))
  })

  await loyaltyCheck('loyalty count remains exact for600 customers while only50 names are read for the preview', async () => {
    for (let id = 6000; id < 6600; id += 1) {
      seedStockFixture(raw.db, () => raw.db.prepare('INSERT INTO customers(id,name) VALUES (?,?)').run(id, `Preview ${id}`))
      seedStockFixture(raw.db, () => raw.db.prepare('INSERT INTO loyalty_point_adjustments(customer_id,points) VALUES (?,?)').run(id, 1000 + id))
    }
    await resetLoyaltyCache()
    const value = await loyalty()
    assert.equal(value.count, 602)
    assert.equal(value.items.length, 50)
    assert.equal(value.items[0].id, 'loyalty-6599')
    const names = ledger.filter(entry => /FROM customers WHERE id IN/.test(entry.sql))
    assert.equal(names.length, 1, 'names are read once for the bounded preview')
    assert.equal(names[0].rows, 50)
    const again = await loyalty()
    assert.deepEqual(again, value)
    assert.equal(statements('loyalty'), 0, 'unchanged cached answer costs no ledger/name reads')
  })
  await loyaltyCheck('uncached loyalty uses bounded per-row pages on either plan', async () => {
    const saved = globalThis.caches
    delete globalThis.caches
    try {
      const value = await loyalty()
      assert.equal(value.count, 602)
      assert.equal(statements('loyalty'), 8, 'settings/count plus four ledgers and one extra adjustment page plus50 names')
      assert.ok(ledger.length < 40, 'the complete summary stays below the Free50query ceiling with headroom for authentication')
      const pages = ledger.filter(entry => /ORDER BY id ASC LIMIT/.test(entry.sql))
      assert.ok(pages.every(entry => entry.rows <= 500))
      console.log(`  measured ${env.PLAN_TIER}: uncached summary ${ledger.length} SQL reads; loyalty${statements('loyalty')}; name rows50; peak page ${Math.max(...pages.map(entry => entry.bytes))} projected bytes (SQLite route harness, authentication mocked)`)
    } finally { globalThis.caches = saved }
  })
  assert.deepEqual(failures, [], 'all loyalty counterexamples must pass')

  console.log(`\n${passed} passed`)
}

module.exports = { raw, load, env, summary, section, cacheModule, ADMIN, ledger }
if (require.main === module) main().catch((error) => { console.error(error); process.exit(1) })
