// The ranking_hour read switch of routes/products.ts, over the real Worker and node:sqlite (scripts/harness/db_backend_world.cjs).
//
// Checks, and the wrong implementation each rejects:
//  1. ON keeps the Products ranking for an hour; OFF for the Paid plan's 60 seconds, and a stock filter keeps 60 either way.
//  2. Every file that writes something the ranking or a filter reads (names, activity, parents, dates, discounts, brand, category,
//     supplier, unit) moves the products version itself, or is a helper whose every caller does; promotion rules move their own.
//     Control: a caller with its bumps removed is found. File by file, not handler by handler.
// Run: node scripts/test-products-r1-switches-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { bootBackendWorld, ROOT } = require('./harness/db_backend_world.cjs')

const SRC = path.join(ROOT, 'src')
const source = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n')

async function rankingLifetime() {
  const world = await bootBackendWorld({ backend: 'd1' })
  const puts = []
  globalThis.caches = { default: { match: async () => undefined, put: async (request, response) => { puts.push({ control: response.headers.get('cache-control'), body: await response.clone().json() }) }, delete: async () => false }, open: globalThis.caches.open }
  try {
    // A ranking is stored only when the database has its data epoch.
    await world.db.prepare("INSERT OR REPLACE INTO system_flags(key, value) VALUES('data_epoch', ?)").bind('a'.repeat(32)).run()
    const ranking = async (switches, filter = '') => {
      await world.addSwitches(switches)
      await world.restart()
      puts.length = 0
      assert.equal((await world.send('GET', `/api/products/search?page=1&pageSize=20&sort=name_asc${filter}`)).status, 200)
      // The ranking is the entry that holds the family keys.
      return puts.filter((put) => Array.isArray(put.body?.keys)).map((put) => put.control)
    }
    assert.deepEqual(await ranking(['catalog_ranked_scope']), ['public, max-age=60'])
    assert.deepEqual(await ranking(['catalog_ranked_scope', 'ranking_hour']), ['public, max-age=3600'])
    assert.deepEqual(await ranking(['catalog_ranked_scope', 'ranking_hour'], '&stockState=out'), ['public, max-age=60'], 'a stock filter keeps the plan figure')
  } finally {
    world.close()
  }
}

// ---- 3. writers -----------------------------------------------------------

const ORDER_COLUMNS = /\b(?:name|name_key|is_active|parent_id|created_at|discount_\w+|brand|brands|category|categories|supplier|unit|tags|is_group|barcode|sku)\s*=/
const WRITE = /(?:UPDATE(?:\s+OR\s+\w+)?|INSERT(?:\s+OR\s+\w+)?\s+INTO|DELETE\s+FROM)\s+products\b[^`]{0,400}/g
const BUMPS = /bumpVersions?\([^)]*['"]products['"]|bumpChange\(ctx, \['products'|['"]products['"][^\n]*Versions|Versions\.push\([^)]*['"]products['"]/

// Every return raises one named list of versions, and a group cancel asks productListVersions (lib/removedProducts.ts): a call that hands either over is read
// with what it holds.
const NAMED_LIST = 'lib/returnCacheVersions.ts'
const announces = (read, file) => {
  const list = /RETURN_WRITE_CACHE_NAMESPACES = (\[[^\]]*\])/.exec(read(NAMED_LIST))[1]
  return BUMPS.test(read(file).replace(/(bumpVersions?\([^)]*?)RETURN_WRITE_CACHE_NAMESPACES/g, `$1${list}`).replace(/(bumpVersions?\([^)]*?)productListVersions\([^)]*\)/g, "$1'products'"))
}

/** A write that can move a product in the ranking or in or out of a filtered list; a stock or cost figure alone cannot (stock has its own version). */
function movesRanking(statement) {
  if (/^(?:INSERT|DELETE)/.test(statement)) return true
  const set = statement.slice(statement.search(/\bSET\b/i) + 3).split(/\bWHERE\b/i)[0]
  // A column named at run time (no literal column, or `${...} =`) counts.
  return !/\b[a-z_]+\s*=/.test(set) || /\}\s*=/.test(set) || ORDER_COLUMNS.test(set)
}

// Helpers that only build or run the write; each caller announces it.
const BY_CALLER = {
  'lib/productDelete.ts': ['lib/reviewApply.ts', 'lib/undoAppliers.ts', 'routes/products.ts'],
  'lib/productResolveChoices.ts': ['lib/undoAppliers.ts', 'routes/products.ts'],
  'lib/productWrites.ts': ['lib/createFold.ts', 'lib/reviewApply.ts', 'lib/stockSession.ts', 'routes/products.ts'],
  'lib/renameCascade.ts': ['routes/lookups.ts', 'routes/products.ts'],
  'lib/contactMerge.ts': ['routes/contacts.ts'],
  'lib/datedStockCountDecisions.ts': ['routes/inventory.ts'],
  'lib/stockActionCommit.ts': ['lib/importEngine.ts'],
  // The Undo and Redo of a removal of many.
  'lib/productBulkRemoval.ts': ['lib/undoAppliers.ts'],
  // A removed product comes back with its goods, or goes again. That the kept lists follow at once is run in test-removed-product-comes-back-pure.cjs.
  'lib/removedProducts.ts': ['lib/returnBulkAction.ts', 'lib/returnExchangeCreate.ts', 'lib/saleBulkStatus.ts', 'routes/returns.ts', 'routes/sales.ts'],
}

// Its write is assembled from CATALOG_COST_WRITES: cost columns only.
const COST_ONLY = 'lib/catalogCostRecompute.ts'
function costOnly() {
  const set = /function buildCatalogCostSetSql[\s\S]*?return `([\s\S]*?)`\n\}/.exec(source(COST_ONLY))[1]
  assert.deepEqual([...set.matchAll(/^\s*(\w+) =/gm)].map((m) => m[1]), ['cost_price_usd', 'purchase_price_usd'])
}

const files = () => fs.readdirSync(SRC, { recursive: true }).map(String).filter((n) => n.endsWith('.ts')).map((n) => n.split(path.sep).join('/'))

function silentWriters(read) {
  const silent = []
  for (const file of files()) {
    const moving = [...read(file).matchAll(WRITE)].map((m) => m[0]).filter(movesRanking)
    if (!moving.length || announces(read, file) || file === COST_ONLY) continue
    const callers = BY_CALLER[file]
    if (!callers) { silent.push(`${file}: ${moving[0].slice(0, 80).replace(/\s+/g, ' ')}`); continue }
    for (const caller of callers) if (!announces(read, caller)) silent.push(`${caller} (writes through ${file})`)
  }
  return silent
}

function writers() {
  costOnly()
  assert.deepEqual(silentWriters(source), [])
  const stripped = (file) => (file === 'routes/lookups.ts' ? source(file).replace(/bumpVersions\(c\.env, \['products', /g, 'bumpVersions(c.env, [') : source(file))
  assert.ok(silentWriters(stripped).some((line) => line.startsWith('routes/lookups.ts (writes through lib/renameCascade.ts')), 'control: a caller that stops announcing is found')
  const shorter = (file) => (file === NAMED_LIST ? source(file).replace("['products', ", '[') : source(file))
  assert.deepEqual(silentWriters(shorter).map((line) => line.split(' ')[0]), ['lib/returnBulkAction.ts', 'lib/returnExchangeCreate.ts', 'routes/returns.ts'], 'control: the named list without products is found')
  assert.deepEqual(files().filter((file) => file !== 'lib/removedProducts.ts' && /\bexecuteGoodsMove\(/.test(source(file))).sort(), BY_CALLER['lib/removedProducts.ts'], 'whoever moves goods through lib/removedProducts.ts is listed')
  for (const [file, callers] of Object.entries(BY_CALLER)) for (const caller of callers) assert.match(source(caller), new RegExp(`/${path.basename(file, '.ts')}'`), `${caller} still calls ${file}`)
  const rules = files().filter((file) => /(?:UPDATE|INSERT INTO|DELETE FROM)\s+promotion_rules\b/.test(source(file)))
  // The ranking's key holds both versions, so either one ends the stored order.
  for (const file of rules) assert.ok(BUMPS.test(source(file)) || /bumpVersions?\([^)]*['"]promotions['"]/.test(source(file)), `${file} announces a promotion rule change`)
  assert.ok(rules.length >= 2)
}

async function main() {
  await rankingLifetime()
  console.log('PASS ranking_hour keeps the ranking 3600 s; without it 60 s')
  writers()
  console.log('PASS every writer of what the ranking reads announces it, itself or through its callers')
  console.log('\nall checks passed')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
