'use strict'
// GET /api/portal/catalog/products/search with a typed text: with the switch web_list on, one pass over the finds gives the order, the
// total, the letter bar and the page's rows (lib/familyPagination.ts paginateFoundFamilies). Every answer must be the one the statement gives: the same products in the same
// order, the same total, pages and letters, for every view, order, page and filter of the website.
// The whole Worker runs on two copies of one made-up shop, one with the switch and one without.
// Run: node scripts/test-website-search-one-pass-pure.cjs
const assert = require('node:assert/strict')
const { DatabaseSync } = require('node:sqlite')
const { loadAll } = require('./harness/load_migrations.cjs')
const { workerScript, d1, memoryKv, memoryR2, memoryCaches, durableObject } = require('./harness/inventory-check-whole-worker.cjs')

const BRANDS = ['Laneige', 'laneige', ' Éclat', 'Éclat', 'ក្រែម', '3CE', 'Rom&nd', 'rom&nd', '', null, '  ', '“Quote”', '😀 Smile', '\uffee Wide', 'Zed']
const CATEGORIES = ['Serum', 'serum ', 'Lip', 'ម៉ាស់', '', null]
const WORDS = ['Serum', 'Cream', 'ក្រែម', 'Glow', 'Lip', '50ml', 'Éclair', 'SPF50', 'Mask', 'សេរ៉ូម', '😀', '\uffee']

function seed(raw) {
  raw.exec("INSERT INTO system_flags(key,value) VALUES('stock_transaction_permit','legacy-separate-pool-v1')")
  const add = raw.prepare(`INSERT INTO products(id,name,brand,category,barcode,sku,is_active,parent_id,selling_price_usd,selling_price_khr,stock_quantity,created_at,discount_enabled,discount_type,discount_percent)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'percent',?)`)
  const stock = raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,?)')
  let id = 1000
  const put = (name, more = {}) => {
    id += 1
    const price = 'price' in more ? more.price : (id * 7) % 23 / 2, quantity = more.active === 0 ? 0 : id % 5 === 0 ? 0 : id % 9
    add.run(id, name, 'brand' in more ? more.brand : BRANDS[id % BRANDS.length], 'category' in more ? more.category : CATEGORIES[id % CATEGORIES.length], more.barcode ?? `885${String(1e9 + id)}`, `SKU-${id}`, more.active ?? 1,
      more.parent ?? null, price, price === null ? null : price * 4000, quantity, `2026-${String(1 + id % 12).padStart(2, '0')}-10 08:00:00`, id % 11 === 0 ? 1 : 0, id % 11 === 0 ? 10 : null)
    if (more.active !== 0) stock.run(id, quantity)
    return id
  }
  raw.exec('BEGIN')
  for (let i = 0; i < 900; i += 1) {
    const name = `${WORDS[i % 12]} ${WORDS[(i * 5 + 3) % 12]} ${i % 300}`
    const first = put(name)
    // The same name again (one card): another brand, another price, another letter.
    if (i % 4 === 0) put(name.toUpperCase(), { brand: BRANDS[(i + 4) % BRANDS.length] })
    if (i % 4 === 1) put(`  ${name}`, { price: null })
    // A variant with a name of its own under its parent.
    if (i % 6 === 2) put(`${name} variant serum`, { parent: first, brand: BRANDS[(i + 7) % BRANDS.length] })
    if (i % 20 === 3) put(name, { active: 0 })
  }
  for (let i = 0; i < 400; i += 1) put(`Bulk Pack ${i}`, { brand: i % 2 ? 'Bulkco' : 'bulkco' })
  // A variant under a parent with the name and the brand of a card of its own: one name under that letter, two cards.
  for (let i = 0; i < 6; i += 1) { put(`Twin Serum ${i}`, { brand: 'Laneige' }); put(`Twin Serum ${i}`, { brand: 'Laneige', parent: put(`Mother Serum ${i}`, { brand: 'Zed' }) }) }
  // Cards of two rows and no variant: the same brand twice, two brands, no brand.
  for (let i = 0; i < 40; i += 1) for (const brand of [BRANDS[i % BRANDS.length], BRANDS[(i % 3 ? i : i + 5) % BRANDS.length]]) put(`Pair Toner ${i}`, { brand })
  raw.exec('COMMIT')
  raw.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
}

async function shop(script, on) {
  const raw = new DatabaseSync(':memory:'), statements = [], errors = []
  raw.exec('PRAGMA foreign_keys = OFF')
  for (const sql of loadAll()) raw.exec(sql)
  const db = d1(raw), counted = { prepare: (sql) => { statements.push(sql); return db.prepare(sql) }, batch: (list) => db.batch(list) }
  const env = { DB: counted, CACHE: memoryKv(), ASSETS: memoryR2(), BROADCAST_HUB: durableObject(), SYNC_UPLOADS: durableObject(), PLAN_TIER: 'paid', BUSINESS_OS_PUBLIC_URL: 'https://shop.example.test', BUSINESS_OS_ADMIN_PASSWORD: 'Test-Admin-Pass-2026', BUSINESS_OS_ORGANIZATION_SLUG: 'testorg', EPOCH_SETTLE_MS: '0' }
  const sink = { log() {}, info() {}, debug() {}, warn() {}, error: (...text) => { errors.push(text.map(String).join(' ')) } }, mod = { exports: {} }
  seed(raw)
  raw.prepare("INSERT INTO system_flags(key,value) VALUES('read_switches',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ epoch: 1, switches: { web_list: on ? 'on' : 'off' } }))
  script.runInThisContext()(mod.exports, require, mod, setTimeout, memoryCaches(), async () => { throw new TypeError('no network') }, sink)
  const ask = async (query) => {
    const waits = []
    const response = await mod.exports.default.fetch(new Request(`https://shop.example.test/api/portal/catalog/products/search?${query}`, { headers: { accept: 'application/json' } }), env, { waitUntil: (work) => waits.push(work), passThroughOnException() {} })
    const text = await response.text()
    await Promise.all(waits)
    assert.equal(response.status, 200, `${query}: ${text.slice(0, 200)}`)
    return JSON.parse(text)
  }
  return { ask, statements, errors }
}

const ONE_PASS = /SELECT COUNT\(\*\) AS total, group_concat\(ids, ';'\) AS ids/
const TEXTS = ['serum', 'Serum 12', 'cream glow', 'ក្រែម', 'សេរ៉ូម', 'glow lip', 'm', 'ml', 'spf50', 'eclair', 'laneige', 'rom&nd', 'bulk', 'bulk pack 7', 'toner', 'pair toner 1', '😀', '\uffee', 'variant', 'sku-1050', '8851000001050', 'serum,mask', 'nothing of this name', 'srum']
function queries() {
  const list = []
  const q = (text, more = '') => list.push(`q=${encodeURIComponent(text)}&pageSize=24${more}`)
  for (const text of TEXTS) {
    for (const view of ['brand', 'category', 'all']) for (const sort of ['featured', 'name_asc', 'name_desc', 'price_asc', 'price_desc']) q(text, `&view=${view}&sort=${sort}&page=1`)
    for (const page of [2, 5, 400]) q(text, `&page=${page}`)
    for (const filter of ['&initial=L', '&initial=%E1%9E%80', '&promo=promoted', '&brand=Laneige', '&category=Serum', '&stockState=in_stock', '&stockState=out_of_stock&branchId=1', '&branchId=1', '&brand=Zed&page=2']) q(text, filter)
  }
  return list
}

async function check(edits, only) {
  const script = await workerScript(edits), before = await shop(script, false), after = await shop(script, true)
  let found = 0, large = 0, lettered = 0, fewer = 0, signs = 0
  for (const query of only ?? queries()) {
    const old = await before.ask(query), from = after.statements.length
    const now = await after.ask(query)
    assert.deepEqual(now, old, query)
    if (old.total) found += 1
    if (old.total > 100) large += 1
    if (old.initials.length > 5) lettered += 1
    const run = after.statements.slice(from)
    // A text of signs alone is no search: the website shows its whole list.
    if (!/[\p{L}\p{N}]/u.test(new URLSearchParams(query).get('q'))) signs += 1
    else if (run.filter((sql) => /products_fts MATCH/.test(sql)).length <= (/initial=|promo=/.test(query) ? 2 : 1) && run.some((sql) => ONE_PASS.test(sql)) && !run.some((sql) => /__family_total/.test(sql))) fewer += 1
  }
  assert.deepEqual([...new Set([...before.errors, ...after.errors])], [], 'no read failed on the way')
  assert.ok(!before.statements.some((sql) => ONE_PASS.test(sql)), 'without the switch the old statements answer')
  return { asked: (only ?? queries()).length, found, large, lettered, fewer, signs }
}

const SOME = ['toner', 'serum', 'ក្រែម', 'bulk', 'glow lip', 'm'].flatMap((text) => ['', '&sort=price_asc', '&sort=price_desc&view=all', '&view=category&page=2', '&sort=name_desc', '&initial=L'].map((more) => `q=${encodeURIComponent(text)}&pageSize=24${more}`))
const FAMILY = 'lib/familyPagination.ts'
const FAULTS = {
  'a name under two cards counts twice': { [FAMILY]: [['[...new Set(JSON.parse(lettered) as Array<string | null>)]', '(JSON.parse(lettered) as Array<string | null>)']] },
  'variants count as their card': { [FAMILY]: [['CASE WHEN SUM(children) > 0 THEN', 'CASE WHEN SUM(children) < 0 THEN']] },
  'a card with two rows counts its letter twice': { [FAMILY]: [['group_concat(DISTINCT unicode(__letter))', 'group_concat(unicode(__letter))']] },
  'the letters are those of the chosen letter': { 'routes/portal.ts': [['(railIsPage ? { ...rest, rail } : { ...rest, rail: undefined })', '({ ...rest, rail })']] },
  'a product without a brand gets a letter': { [FAMILY]: [["json_quote(NULLIF(__letter, '') || __card)", "json_quote(COALESCE(__letter, '') || __card)"]] },
  'the letters are not in order': { [FAMILY]: [['.sort((x, y) => compareStored(x.value, y.value))\n}', '\n}']] },
  'the cards are in no order': { [FAMILY]: [['lettered FROM families ORDER BY ${opts.familyOrderSql}, family_root_id ASC LIMIT -1', 'lettered FROM families LIMIT -1']] },
  'a card shows a row twice': { [FAMILY]: [['group_concat(DISTINCT __id)', "(group_concat(__id) || ',' || MIN(__id))"]] },
  'the page after the next': { [FAMILY]: [['.slice(from)\n', '.slice(from + 1)\n']] },
  'the total is the page': { [FAMILY]: [['total: found.total, page', 'total: items.length, page']] },
  'a failed pass is not noticed': { [FAMILY]: [['LIMIT -1)\n', 'LIMIT -1) WHERE missing_column\n']] },
}

;(async () => {
  const seen = await check()
  assert.ok(seen.found > seen.asked / 2 && seen.large > 60 && seen.lettered > 100, `the searches find enough: ${JSON.stringify(seen)}`)
  assert.ok(seen.fewer === seen.asked - seen.signs && seen.signs < 60, `every typed search takes the new road: ${JSON.stringify(seen)}`)
  console.log(`PASS ${seen.asked} website searches the same on both roads (${seen.found} with finds, ${seen.large} with more than 100)`)
  for (const [name, edits] of Object.entries(FAULTS)) {
    await assert.rejects(check(edits, SOME), assert.AssertionError, `planted fault not found: ${name}`)
    console.log(`PASS found: ${name}`)
  }
})().catch((error) => { console.error(error); process.exit(1) })
