'use strict'
// GET /api/products/possible-duplicates?ids= (the marks on the rows of the Products list) against the whole sweep the Conflicts tab reads, on real SQLite with every migration applied.
// For random catalogues and random rows the short answer holds exactly the sweep's same-barcode groups with one of those rows, member by member, figures included; it reads no product it does not
// need; it asks for the same right; and planted faults are caught.
// Run (from cloudflare/): node scripts/test-row-twins-by-id-pure.cjs
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')

const ctx = { waitUntil: (p) => { p?.catch?.(() => {}) }, passThroughOnException: () => {} }
let version = 0
const cache = {
  cachedJsonResponse: async (_request, _ctx, _version, _ttl, compute) => compute(), getVersionWithFallback: async () => String(version), getVersionsWithFallback: async (_env, list) => list.map(() => String(version)),
  getVersion: async () => String(version), bumpVersion: async () => { version += 1 }, bumpVersions: async () => { version += 1 }, cacheIdentity: () => undefined, isUnsafeVersion: () => false, deploymentId: () => 'dev',
}
const h = createProductsRouteHarness({ overrides: { '../lib/cache': cache } })
h.setActionTier(() => 'full')
const raw = h.raw.db
const statements = []
const prepare = h.db.prepare
h.db.prepare = (sql) => { statements.push(sql); return prepare(sql) }
const get = async (path) => { statements.length = 0; const res = await h.app.request(`http://local${path}`, { method: 'GET' }, { DB: h.raw }, ctx); return { status: res.status, body: await res.json() } }

let seed = 50
const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
const NAMES = ['Rose Balm', 'rose balm', 'Rose  Balm', 'Rose Balm ', 'Lip Oil', 'LIP OIL', 'Soap', 'ក្រែម', 'ក្រែម ']
const CODES = ['8850001', ' 8850001', '8850001 ', '08850001', '885-0001', '8850002', '8850002', '601', '0601', '0000', '', ' ', null, 'ABC12', 'abc12', '885 0002', '8850003']
raw.exec("INSERT INTO branches (id, name, is_active, is_default) VALUES (1, 'Main', 1, 1)")
function fill(count) {
  raw.exec("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'; DELETE FROM branch_stock; DELETE FROM products; DELETE FROM product_duplicate_dismissals")
  const add = raw.prepare('INSERT INTO products (id, name, barcode, is_active, is_group, cost_price_usd, selling_price_usd, image_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  for (let id = 1; id <= count; id += 1) {
    const own = rnd(3) === 0
    add.run(id * 3, own ? `Own ${id}` : NAMES[rnd(NAMES.length)], own ? `77000${id}` : CODES[rnd(CODES.length)], rnd(8) ? 1 : 0, rnd(12) ? 0 : 1, rnd(9), rnd(9) + 1, rnd(2) ? `p${id}.jpg` : null)
    raw.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (?, 1, ?)').run(id * 3, 0)
  }
  raw.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
  for (const code of ['8850002', '8850001', 'ABC12', '0000']) if (rnd(3) === 0) raw.prepare("INSERT INTO product_duplicate_dismissals (cluster_type, cluster_value) VALUES ('barcode', ?)").run(code)
  if (rnd(2)) raw.prepare("INSERT INTO product_duplicate_dismissals (cluster_type, cluster_value) VALUES ('name', '8850003')").run()
}

// The rounds in which the short answer differs from the sweep.
async function rounds(count) {
  const seen = { groups: 0, dismissed: 0, wrong: 0 }
  for (let round = 0; round < count; round += 1) {
    fill(12 + rnd(50))
    const ids = raw.prepare('SELECT id FROM products').all().map((row) => row.id).filter(() => rnd(4) === 0)
    if (!ids.length) continue
    const all = await get('/possible-duplicates')
    const some = await get(`/possible-duplicates?ids=${ids.join(',')}`)
    assert.equal(all.status, 200); assert.equal(some.status, 200)
    const want = all.body.clusters.filter((cluster) => cluster.type === 'barcode' && cluster.products.some((product) => ids.includes(product.id)))
    const order = (list) => [...list].sort((a, b) => (a.value < b.value ? -1 : 1))
    seen.groups += want.length
    seen.dismissed += raw.prepare("SELECT COUNT(*) AS n FROM product_duplicate_dismissals WHERE cluster_type = 'barcode'").get().n
    try { assert.deepEqual(order(some.body.clusters), order(want)) } catch (error) { seen.wrong += 1; seen.first ??= error }
  }
  return seen
}

;(async () => {
  const seen = await rounds(300)
  if (seen.wrong) throw seen.first
  assert.ok(seen.groups > 300 && seen.dismissed > 100, JSON.stringify(seen))
  console.log(`PASS 300 random catalogues: the rows' groups are the sweep's (${seen.groups} groups, ${seen.dismissed} Keep both rulings)`)

  // No walk of the catalogue, and nothing after the first read when no row shares a barcode.
  fill(60)
  const lonely = raw.prepare("SELECT id FROM products WHERE name LIKE 'Own %' AND is_active = 1").all().map((row) => row.id)
  const none = await get(`/possible-duplicates?ids=${lonely.join(',')}`)
  assert.deepEqual(none.body, { success: true, clusters: [] })
  assert.equal(statements.length, 1, 'rows without a twin cost one statement')
  const plan = raw.prepare(`EXPLAIN QUERY PLAN ${statements[0]}`).all({ ids: '[1]' }).map((row) => row.detail).join(' | ')
  assert.ok(/SEARCH p USING INDEX idx_products_barcode_key/.test(plan) && /SEARCH l USING INTEGER PRIMARY KEY/.test(plan) && !/SCAN (p|l|products)\b/.test(plan) && !/ORDER BY/.test(plan), plan)
  console.log('PASS the read is a seek per barcode')

  for (const bad of ['', 'x', '1,', '0', '-4', '1.5', Array.from({ length: 2001 }, (_, i) => i + 1).join(',')]) assert.equal((await get(`/possible-duplicates?ids=${bad}`)).status, 400, `ids=${bad.slice(0, 12)} is refused`)
  h.setActionTier(() => 'review')
  assert.equal((await get('/possible-duplicates?ids=3')).status, 403, 'the same right as the whole sweep')
  h.setActionTier(() => 'full')
  console.log('PASS wrong ids and a missing right are refused')

  const faults = {
    'inactive products count': (sql) => sql.replace('+p.is_active = 1', '1 = 1'),
    'group rows count': (sql) => sql.replace('AND COALESCE(p.is_group, 0) = 0', ''),
    'the barcode is compared as stored': (sql) => sql.replace(/WHERE ltrim\(lower\(replace\(replace\(trim\(COALESCE\(p\.barcode, ''\)\), ' ', ''\), '-', ''\)\), '0'\) IN \(\s*SELECT ltrim\(lower\(replace\(replace\(trim\(COALESCE\(l\.barcode, ''\)\), ' ', ''\), '-', ''\)\), '0'\)/, 'WHERE p.barcode IN (SELECT l.barcode'),
    'Keep both is forgotten': (sql) => sql.replace("cluster_type = 'barcode' AND cluster_value IN", "cluster_type = 'none' AND cluster_value IN"),
    'every ruling counts': (sql) => sql.replace("WHERE cluster_type = 'barcode' AND cluster_value IN", 'WHERE cluster_value IN'),
  }
  const honest = h.db.prepare
  for (const [name, change] of Object.entries(faults)) {
    let changed = 0
    h.db.prepare = (sql) => { const next = /json_each\(@ids\) j|SELECT cluster_value/.test(sql) ? change(sql) : sql; if (next !== sql) changed += 1; return honest(next) }
    const result = await rounds(120)
    assert.ok(changed > 0 && result.wrong > 0, `planted fault not caught: ${name} (${changed} statements changed)`)
    console.log(`PASS planted fault is caught: ${name} (${result.wrong} of 120)`)
  }
})().catch((error) => { console.error(error); process.exitCode = 1 })
