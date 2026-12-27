// G39 efficiency item 1: the Dashboard stock/expiry overview.
//
//  1. PARITY: getFamilyStockOverview (one statement, one family pass) equals
//     getFamilyStockStats + getFamilyStockAlertPage(low) + (out) -- the three
//     helpers the Dashboard used -- on seeded catalogs that exercise grouped
//     families, header-only families, healthy-sibling suppression, ties,
//     negative stock, null thresholds, all three low-stock configs, and
//     preview truncation. Fixture coverage is asserted, so a fixture that
//     stopped discriminating fails instead of passing vacuously.
//  2. COST: old path = 5 family passes + 2 expiry statements; new = 1 + 2.
//  3. INDEX 0228: the expiry list/count walked every active product (plan
//     control) and now seek idx_products_active_expiry_day with no temp sort;
//     results identical with and without it, including malformed dates.
//  4. CACHE: a repeat load reads no family/expiry rows; a new isolate reads
//     the shared cache; a STOCK bump (and a PRODUCTS bump) invalidates --
//     control: the same stock change WITHOUT a bump is still served cached,
//     proving the version is what invalidates; low-stock config, the shop day
//     and the plan-tiered TTL change the answer; a version-read fault is
//     computed fresh and never cached; a failed compute is not memoised.
//     HANG-2: a computation still running is shared inside one request only (workerd ties a promise to the
//     request that created it, so a request that answers first must not hold the next one); only a FINISHED
//     value reaches other requests, and an older start never replaces a newer memo.
//  5. Server-applied undo/redo bumps 'stock' (the one writer that did not).
//
// Real migration chain through harness/d1compat.cjs (D1's expression depth
// 100). Run: node scripts/test-dashboard-stock-overview-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const { SRC, load, counting, modules, rng, fixtureWrite, seedCatalog, LOW_CONFIGS, heavy, cacheWorld: buildCacheWorld } = require('./harness/dashboard_overview_world.cjs')

let passed = 0
async function check(name, fn) { await fn(); passed++; console.log('PASS', name) }

async function main() {
  const migrations = loadAll()
  const guarded=openDb(migrations)
  assert.throws(()=>guarded.prepare("INSERT INTO products(name) VALUES('guard control')").run(),/stock_transaction_required/)
  guarded.db.close()

  await check('PARITY: one statement equals stats + low page + out page, on every config and preview size', async () => {
    const coverage = { truncatedLow: 0, truncatedOut: 0, lowOnly: 0, outOnly: 0, headerOnlyFamily: 0, lowRepNotMin: 0 }
    for (const seed of [1, 7, 42]) {
      const db = openDb(migrations)
      seedCatalog(db, seed)
      const cdb = counting(db)
      const { familyStockStats } = modules(cdb)
      // Coverage probes against the raw rows.
      coverage.headerOnlyFamily += db.prepare(`SELECT COUNT(*) n FROM products h WHERE h.is_group=1 AND h.parent_id=0 AND h.is_active=1
        AND NOT EXISTS (SELECT 1 FROM products m WHERE m.is_active=1 AND m.name_key=h.name_key AND m.id<>h.id)`).get().n
      for (const lowStock of LOW_CONFIGS) {
        for (const previewSize of [1, 3, 10, 1000]) {
          const stats = await familyStockStats.getFamilyStockStats({ db: cdb, lowStock, joinSql: '', whereSql: 'WHERE p.is_active = 1', params: {}, qtyExpr: 'COALESCE(p.stock_quantity, 0)' })
          const low = await familyStockStats.getFamilyStockAlertPage({ db: cdb, lowStock, state: 'low', page: 1, pageSize: previewSize })
          const out = await familyStockStats.getFamilyStockAlertPage({ db: cdb, lowStock, state: 'out', page: 1, pageSize: previewSize })
          const one = await familyStockStats.getFamilyStockOverview({ db: cdb, lowStock, previewSize })
          const label = `seed ${seed} ${JSON.stringify(lowStock)} preview ${previewSize}`
          assert.deepEqual(one.stats, stats, `stats ${label}`)
          assert.deepEqual(one.low, low, `low page ${label}`)
          assert.deepEqual(one.out, out, `out page ${label}`)
          if (low.hasMore) coverage.truncatedLow++
          if (out.hasMore) coverage.truncatedOut++
          if (low.total > 0) coverage.lowOnly++
          if (out.total > 0) coverage.outOnly++
          for (const item of low.items) {
            // A representative that is not simply the family's minimum-qty row.
            const min = db.prepare('SELECT MIN(COALESCE(stock_quantity,0)) q FROM products WHERE is_active=1 AND name=?').get(item.name).q
            if (item.stock_quantity !== min) coverage.lowRepNotMin++
          }
        }
      }
    }
    assert.ok(coverage.truncatedLow > 0 && coverage.truncatedOut > 0, `fixture must truncate both previews ${JSON.stringify(coverage)}`)
    assert.ok(coverage.lowOnly > 0 && coverage.outOnly > 0, 'fixture must have low and out families')
    assert.ok(coverage.headerOnlyFamily > 0, 'fixture must have a header-only family')
    assert.ok(coverage.lowRepNotMin > 0, 'fixture must make the low representative rule matter (an out member in a low family)')
    console.log('   coverage', JSON.stringify(coverage))
  })

  await check('COST: old Dashboard stock block = 5 family passes + 2 expiry statements; new = 1 + 1', async () => {
    const db = openDb(migrations)
    seedCatalog(db, 3)
    const cdb = counting(db)
    const { familyStockStats, overview } = modules(cdb)
    const lowStock = LOW_CONFIGS[0]
    const families = () => cdb.log.filter((sql) => /family_agg AS/.test(sql)).length
    const expiry = () => cdb.log.filter((sql) => /COALESCE\(p\.expiry_alert_days, 30\)/.test(sql)).length
    // The old composition, verbatim from the pre-change compat.ts.
    await familyStockStats.getFamilyStockStats({ db: cdb, lowStock, joinSql: '', whereSql: 'WHERE p.is_active = 1', params: {}, qtyExpr: 'COALESCE(p.stock_quantity, 0)' })
    await familyStockStats.getFamilyStockAlertPage({ db: cdb, lowStock, state: 'low', page: 1, pageSize: 10 })
    await familyStockStats.getFamilyStockAlertPage({ db: cdb, lowStock, state: 'out', page: 1, pageSize: 10 })
    assert.equal(families(), 5, 'CONTROL: the old block runs five family passes')
    cdb.log.length = 0
    await overview.computeDashboardStockOverview({}, lowStock)
    assert.equal(families(), 1, 'one family pass')
    assert.equal(expiry(), 1, 'the expiry list carries its count')
    assert.equal(cdb.log.length, 2, 'two statements in total')
  })

  await check('INDEX 0228: expiry list/count walked the active catalog; now seek the partial index, same rows', async () => {
    const before = openDb(loadAll({ through: 227 }))
    const seedExpiry = (db) => fixtureWrite(db,()=>db.exec(`
      INSERT INTO products (id, name, is_active, expiry_date, expiry_alert_days) VALUES
        (1,'past',1,date('now','-3 day'),30),(2,'soon',1,date('now','+5 day'),30),(3,'later',1,date('now','+60 day'),30),
        (4,'later wide',1,date('now','+60 day'),90),(5,'inactive soon',0,date('now','+1 day'),30),(6,'no date',1,NULL,30),
        (7,'empty',1,'',30),(8,'garbage',1,'not a date',30),(9,'with time',1,datetime('now','+2 day'),NULL),
        (10,'zero window',1,date('now'),0),(11,'negative window',1,date('now','+1 day'),-5),(12,'fraction',1,date('now','+1 day'),1.5),
        (13,'text window',1,date('now','+1 day'),'abc'),(14,'tie a',1,date('now','+7 day'),30),(15,'tie b',1,date('now','+7 day'),30);
      INSERT INTO products (name, is_active, stock_quantity) SELECT 'bulk ' || value, 1, 5 FROM json_each('[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20]');`))
    seedExpiry(before)
    // The products' own dates as the Dashboard read them until lib/expiryAlerts.ts, which seeks the same index (test-expiry-alerts-pure.cjs).
    const DASHBOARD_EXPIRY_WHERE_SQL = "p.is_active = 1 AND expiry_date IS NOT NULL AND date(expiry_date) <= date('now', '+' || COALESCE(expiry_alert_days, 30) || ' day')"
    const LIST = `SELECT id, name, category, unit, expiry_date, CAST(julianday(expiry_date) - julianday('now') AS INTEGER) AS days_until_expiry
      FROM products p WHERE ${DASHBOARD_EXPIRY_WHERE_SQL} ORDER BY date(expiry_date) ASC LIMIT 10`
    const COUNT = `SELECT COUNT(*) AS count FROM products p WHERE ${DASHBOARD_EXPIRY_WHERE_SQL}`
    const plan = (db, sql) => db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail).join(' | ')
    const listBefore = plan(before, LIST), countBefore = plan(before, COUNT)
    assert.match(listBefore, /idx_products_active_grouped_pg \(is_active=\?\)/, `CONTROL list walks the active catalog: ${listBefore}`)
    assert.match(listBefore, /TEMP B-TREE/, `CONTROL list sorts: ${listBefore}`)
    assert.doesNotMatch(countBefore, /idx_products_active_expiry_day/, countBefore)
    const rowsBefore = [before.db.prepare(LIST).all(), before.db.prepare(COUNT).get()]

    const migration = fs.readFileSync(path.join(__dirname, '../migrations/0228_dashboard_expiry_index.sql'), 'utf8')
    assert.ok(!migration.includes('\r'), '0228 is LF-only')
    assert.equal(fs.readdirSync(path.join(__dirname, '../migrations')).filter((f) => f.startsWith('0228')).length, 1, 'one file claims 0228')
    before.exec(migration)
    const listAfter = plan(before, LIST), countAfter = plan(before, COUNT)
    console.log('   EQP list  before:', listBefore, '\n   EQP list  after :', listAfter)
    console.log('   EQP count before:', countBefore, '\n   EQP count after :', countAfter)
    assert.match(listAfter, /SEARCH p USING INDEX idx_products_active_expiry_day \(is_active=\?\)/, listAfter)
    assert.doesNotMatch(listAfter, /TEMP B-TREE/, listAfter)
    assert.match(countAfter, /SEARCH p USING INDEX idx_products_active_expiry_day \(is_active=\?\)/, countAfter)
    const rowsAfter = [before.db.prepare(LIST).all(), before.db.prepare(COUNT).get()]
    assert.deepEqual(rowsAfter, rowsBefore, 'identical list and count with the index')
    assert.ok(rowsBefore[1].count >= 4, `fixture has several expiring rows (${rowsBefore[1].count})`)
    // ANALYZE must not flip it back.
    before.exec('ANALYZE')
    assert.match(plan(before, LIST), /idx_products_active_expiry_day/)
    before.exec(migration)
    assert.equal(before.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='idx_products_active_expiry_day'").get().n, 1, 'idempotent')
    before.exec('DROP INDEX IF EXISTS idx_products_active_expiry_day')
    assert.equal(before.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='idx_products_active_expiry_day'").get().n, 0, 'documented recovery')
    // The full chain (what the Worker runs on) carries it.
    const full = openDb(migrations)
    assert.equal(full.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='idx_products_active_expiry_day'").get().n, 1)
  })

  // ---- cache behaviour --------------------------------------------------
  const cacheWorld = (opts) => buildCacheWorld(migrations, opts)

  await check('CACHE: repeat load = no family/expiry statement; a new isolate reads the shared cache', async () => {
    const w = cacheWorld()
    const a = w.isolate()
    const first = await a.overview.loadDashboardStockOverview(w.env, w.ctx)
    await Promise.all(w.waits)
    assert.equal(heavy(w.cdb), 2, 'miss: 1 family pass + 1 expiry')
    w.cdb.log.length = 0
    const second = await a.overview.loadDashboardStockOverview(w.env, w.ctx)
    assert.equal(heavy(w.cdb), 0, 'isolate memo hit')
    assert.deepEqual(second, first)
    assert.ok(w.cdb.log.every((sql) => !/\bproducts\b/.test(sql)), `a hit reads no products row (${w.cdb.log.join(' || ')})`)
    const fresh = await w.isolate().overview.loadDashboardStockOverview(w.env, w.ctx)
    assert.equal(heavy(w.cdb), 0, 'Cache API hit in a new isolate')
    assert.deepEqual(fresh, first)
    assert.equal(w.store.size, 1, 'one shared entry, keyed off the request query (range/branch do not fragment it)')
    assert.match([...w.store.keys()][0], /^https:\/\/admin\.example\.test\/__internal-cache\/dashboard-stock-overview\?k=/)
  })

  await check('CACHE CONTROL: a stock change is served cached until the stock version is bumped, then recomputed', async () => {
    const w = cacheWorld()
    const mod = w.isolate()
    const before = await mod.overview.loadDashboardStockOverview(w.env, w.ctx)
    await Promise.all(w.waits)
    // Sell everything: every active product to 0.
    fixtureWrite(w.db,()=>w.db.exec('UPDATE products SET stock_quantity = 0 WHERE is_active = 1'))
    const stale = await mod.overview.loadDashboardStockOverview(w.env, w.ctx)
    assert.deepEqual(stale, before, 'CONTROL: without a bump the cached answer is served (the version is the invalidator)')
    await mod.cache.bumpVersion(w.env, 'stock')
    w.cdb.log.length = 0
    const after = await mod.overview.loadDashboardStockOverview(w.env, w.ctx)
    assert.equal(heavy(w.cdb), 2, 'recomputed after the stock bump')
    assert.notDeepEqual(after.inventory, before.inventory)
    assert.equal(after.inventory.in_stock, 0, 'reflects the sale-out immediately')
    // the same fake clock, so `asOf` is the same instant
    assert.deepEqual(after, await mod.overview.computeDashboardStockOverview(w.env, await mod.lowStockSettings.loadLowStockConfig(w.env), w.ctx.now), 'equals a live compute')
    // A new isolate must not read the pre-bump Cache API entry either.
    const other = await w.isolate().overview.loadDashboardStockOverview(w.env, w.ctx)
    assert.equal(other.inventory.in_stock, 0)
  })

  await check('CACHE: a products bump, a low-stock config change and the shop day each invalidate', async () => {
    const w = cacheWorld()
    w.setClock(Date.UTC(2026, 9, 5, 16, 59, 45))
    const mod = w.isolate()
    await mod.overview.loadDashboardStockOverview(w.env, w.ctx)
    w.cdb.log.length = 0
    await mod.cache.bumpVersion(w.env, 'products')
    await mod.overview.loadDashboardStockOverview(w.env, w.ctx)
    assert.equal(heavy(w.cdb), 2, 'products bump')
    w.cdb.log.length = 0
    w.db.exec("INSERT INTO settings (key, value) VALUES ('low_stock_threshold_mode', 'global') ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    await mod.overview.loadDashboardStockOverview(w.env, w.ctx)
    assert.equal(heavy(w.cdb), 2, 'config change is part of the key, no bump needed')
    w.cdb.log.length = 0
    await mod.overview.loadDashboardStockOverview(w.env, w.ctx)
    assert.equal(heavy(w.cdb), 0, 'CONTROL: same key, same day, inside the TTL = hit')
    w.tick(20 * 1000) // crosses 00:00 in the shop, still inside the 30 s TTL
    await mod.overview.loadDashboardStockOverview(w.env, w.ctx)
    assert.equal(heavy(w.cdb), 2, 'a new shop day (the expiry window moves) even inside the TTL')
  })

  await check('CACHE: TTL is plan-tiered -- Paid 30 s, Free 300 s (Free = fewer rows)', async () => {
    for (const [tier, ttl] of [['paid', 30], ['free', 300]]) {
      const w = cacheWorld({ tier })
      const mod = w.isolate({ planTier: load('lib/planTier.ts') })
      await mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null })
      w.cdb.log.length = 0
      w.tick((ttl - 1) * 1000)
      await mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null })
      assert.equal(heavy(w.cdb), 0, `${tier}: still fresh at ${ttl - 1} s`)
      w.tick(2000)
      await mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null })
      assert.equal(heavy(w.cdb), 2, `${tier}: recomputed after ${ttl} s`)
    }
  })

  await check('FAIL SAFE: a version-read fault computes fresh every time and caches nothing', async () => {
    const w = cacheWorld()
    w.env.CACHE.get = async () => { throw new Error('KV down') }
    const mod = w.isolate()
    await mod.overview.loadDashboardStockOverview(w.env, w.ctx)
    await mod.overview.loadDashboardStockOverview(w.env, w.ctx)
    assert.equal(heavy(w.cdb), 4, 'no memo, no cache without a trustworthy key')
    assert.equal(w.store.size, 0)
  })

  await check('FAIL SAFE: a failed compute is not memoised', async () => {
    const w = cacheWorld()
    let fail = true
    const real = modules(w.cdb).familyStockStats.getFamilyStockOverview
    const mod = w.isolate({ failCompute: async (o) => { if (fail) throw new Error('D1 hiccup'); return real(o) } })
    await assert.rejects(mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null }), /D1 hiccup/)
    fail = false
    const ok = await mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null })
    assert.ok(ok.inventory.total_products > 0)
  })

  await check('HANG-2: a pending computation is shared inside one request only; other requests get a finished value, never a promise', async () => {
    const w = cacheWorld()
    const real = modules(w.cdb).familyStockStats.getFamilyStockOverview
    let computes = 0
    // The first computation never finishes: the request that started it answered or was cancelled.
    const mod = w.isolate({ failCompute: (options) => { computes += 1; return computes === 1 ? new Promise(() => {}) : real(options) } })
    const requestA = { ...w.ctx, cache: null }
    void mod.overview.loadDashboardStockOverview(w.env, requestA)
    void mod.overview.loadDashboardStockOverview(w.env, requestA)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(computes, 1, 'the callers of one request share one computation')
    const answered = await Promise.race([
      mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null }),
      new Promise((resolve) => setTimeout(() => resolve('HELD'), 1500)),
    ])
    assert.notEqual(answered, 'HELD', 'request B must not wait on the computation of request A')
    assert.ok(answered.inventory.total_products > 0)
    assert.equal(computes, 2, 'B computed for itself')
    w.cdb.log.length = 0
    assert.deepEqual(await mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null }), answered)
    assert.equal(heavy(w.cdb), 0, 'the finished value is what the next request shares')
  })

  await check('HANG-2: an older computation that finishes late does not replace a newer memo', async () => {
    const w = cacheWorld()
    const real = modules(w.cdb).familyStockStats.getFamilyStockOverview
    let computes = 0
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const mod = w.isolate({ failCompute: (options) => { computes += 1; return computes === 1 ? gate.then(() => real(options)) : real(options) } })
    const slow = mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await mod.cache.bumpVersion(w.env, 'stock') // a newer key
    w.tick(1000)
    await mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null })
    release()
    await slow
    w.cdb.log.length = 0
    await mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null })
    assert.equal(heavy(w.cdb), 0, 'the newer memo survived the older computation finishing after it')
  })

  // With the buildShare hook the Worker installs (index.ts imports lib/buildShare.ts): the first request to start a key sets a "building
  // since" marker, and a request that finds it fresh waits with a timer of its own, for a bounded time, for the FINISHED value.
  const SHARE_KEY = Symbol.for('business-os.build-share.v1')
  const withBuildShare = async (run) => {
    load('lib/buildShare.ts', { './planTier': load('lib/planTier.ts') })
    try { await run() } finally { delete globalThis[SHARE_KEY] }
  }
  await check('HANG-2b: a request behind a slow computation takes its finished value and computes nothing', async () => {
    const w = cacheWorld()
    const real = modules(w.cdb).familyStockStats.getFamilyStockOverview
    let computes = 0
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const mod = w.isolate({ failCompute: (options) => { computes += 1; return computes === 1 ? gate.then(() => real(options)) : real(options) } })
    await withBuildShare(async () => {
      const a = mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null })
      await new Promise((resolve) => setTimeout(resolve, 60))
      const b = mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null })
      await new Promise((resolve) => setTimeout(resolve, 120))
      release()
      const [first, second] = await Promise.all([a, b])
      assert.equal(computes, 1, 'two requests, one computation')
      assert.deepEqual(second, first)
      assert.equal(heavy(w.cdb), 2, 'one family pass and one expiry statement for both')
    })
  })
  await check('HANG-2b: behind a computation that never finishes, a request answers after the wait plus its own computation, never hangs', async () => {
    const w = cacheWorld()
    const real = modules(w.cdb).familyStockStats.getFamilyStockOverview
    let computes = 0
    const mod = w.isolate({ failCompute: (options) => { computes += 1; return computes === 1 ? new Promise(() => {}) : real(options) } })
    await withBuildShare(async () => {
      void mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null })
      await new Promise((resolve) => setTimeout(resolve, 60))
      const started = Date.now()
      const answered = await Promise.race([
        mod.overview.loadDashboardStockOverview(w.env, { ...w.ctx, cache: null }),
        new Promise((resolve) => setTimeout(() => resolve('HELD'), 3500)),
      ])
      assert.notEqual(answered, 'HELD', 'request B must not wait on the computation of request A')
      assert.ok(answered.inventory.total_products > 0)
      assert.equal(computes, 2, 'B computed for itself')
      const waited = Date.now() - started
      assert.ok(waited >= 900, `B gave A the wait first (${waited} ms)`)
    })
  })

  await check('WIRING: compat.ts serves the stock block from the shared overview; undo/redo bumps stock', async () => {
    const compat = fs.readFileSync(path.join(SRC, 'routes/compat.ts'), 'utf8').replace(/\r\n/g, '\n')
    const summary = compat.slice(compat.indexOf('async function dashboardSummary'), compat.indexOf('async function dashboardAnalytics'))
    assert.match(summary, /loadDashboardStockOverview\(env, overviewCtx\)/)
    assert.doesNotMatch(summary, /getFamilyStockAlertPage|getFamilyStockStats\(|expiry_alert_days/, 'no second copy of the stock queries left in the summary')
    assert.equal((compat.match(/dashboardSummary\(c\.env, c\.req\.query\(\), dashboardOverviewContext\(c\)\)/g) || []).length, 2, '/dashboard and /dashboard/startup')
    const history = fs.readFileSync(path.join(SRC, 'routes/actionHistory.ts'), 'utf8').replace(/\r\n/g, '\n')
    // W3 (6.0.1847/1897): the applier only records what it moved; the route awaits ONE bumpVersions (stock included) before it answers.
    assert.match(history, /await import\('\.\.\/lib\/cache'\)\.then\(\(\{ bumpVersions \}\) => bumpVersions\(c\.env, namespaces\)\)/)
    assert.match(history, /applied = true\n[\s\S]{0,3500}\[\.\.\.\(applier\.name !== STOCK_SESSION_KIND \? \['stock'\] : \[\]\), \.\.\.replayNamespaces\]/)
    assert.match(history, /const bumpNamespaces = [\s\S]{0,1200}await bumpThenAnnounce\(\[\.\.\.bumpNamespaces, /)
    const tiers = load('lib/planTier.ts').PLAN_LIMITS_BY_TIER
    assert.equal(tiers.paid.dashboardStockOverviewCacheSeconds, 30)
    assert.equal(tiers.free.dashboardStockOverviewCacheSeconds, 300)
  })

  console.log(`\n${passed} dashboard stock overview checks passed.`)
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
