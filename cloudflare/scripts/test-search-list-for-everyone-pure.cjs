'use strict'
// GET /api/products/search-index, on the whole Worker: everyone who may search products gets the same list, with its names, brands and codes. The cost wall
// used to empty every text for an account that may not see costs, so the till of such an account found nothing in its list and sent each search to the database.
// Run: node scripts/test-search-list-for-everyone-pure.cjs
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { loadAll } = require('./harness/load_migrations.cjs')
const { workerScript, d1, memoryKv, memoryR2, memoryCaches, durableObject } = require('./harness/inventory-check-whole-worker.cjs')

const LIST = '/api/products/search-index?page=0'
const ROWS = [[1, 'Night Cream', 'Laneige', 'Face', '8850001', 'NC-1'], [2, '12', '3CE', '[1,2]', '{"cost":1}', 'null'], [3, 'ក្រែម មុខ', '', '', '', '']]
// The hash the list had before, for the same rows: what a device with an emptied list still holds.
const oldHash = (page, rows) => {
  let hash = 0x811c9dc5
  for (const unit of Array.from({ length: `1:${page}:${JSON.stringify(rows)}`.length }, (_, i) => `1:${page}:${JSON.stringify(rows)}`.charCodeAt(i))) hash = Math.imul(hash ^ unit, 0x01000193) >>> 0
  return hash.toString(16).padStart(8, '0')
}

async function shop(edits) {
  const script = await workerScript(edits), raw = new DatabaseSync(':memory:')
  raw.exec('PRAGMA foreign_keys = OFF')
  for (const sql of loadAll()) raw.exec(sql)
  const env = { DB: d1(raw), CACHE: memoryKv(), ASSETS: memoryR2(), BROADCAST_HUB: durableObject(), SYNC_UPLOADS: durableObject(), PLAN_TIER: 'paid', BUSINESS_OS_PUBLIC_URL: 'https://shop.example.test', BUSINESS_OS_ADMIN_PASSWORD: 'Test-Admin-Pass-2026', BUSINESS_OS_ORGANIZATION_SLUG: 'testorg', EPOCH_SETTLE_MS: '0' }
  const sink = { log() {}, info() {}, debug() {}, warn() {}, error() {} }, mod = { exports: {} }
  script.runInThisContext()(mod.exports, require, mod, setTimeout, memoryCaches(), async () => { throw new TypeError('no network') }, sink)
  const ask = async (who, url) => {
    const waits = []
    const response = await mod.exports.default.fetch(new Request(`https://admin.example.test${url}`, { headers: { accept: 'application/json', cookie: `bos_session=${who}` } }), env, { waitUntil: (work) => waits.push(work), passThroughOnException() {} })
    const text = await response.text()
    await Promise.all(waits)
    return { status: response.status, text, type: response.headers.get('content-type'), cache: response.headers.get('cache-control') }
  }
  await ask('nobody', '/api/settings') // refused, but it makes the organization and the roles
  raw.exec("INSERT INTO system_flags(key,value) VALUES('stock_transaction_permit','legacy-separate-pool-v1')")
  const add = raw.prepare('INSERT INTO products(id,name,brand,category,barcode,sku,is_active,cost_price_usd,supplier) VALUES(?,?,?,?,?,?,1,7.77,\'Secret Supplier\')')
  for (const row of ROWS) add.run(...row)
  const org = raw.prepare('SELECT id FROM organizations ORDER BY id LIMIT 1').get().id
  Object.entries({ admin: '{"all":true}', till: '{"pos":true}', products: '{"products":true}', stock: '{"inventory":true}', sales: '{"sales":true}', guest: '{}', pictures: '{"pos":true,"products_image_only":true,"products_image_only_show_brand":true}' }).forEach(([name, permissions], i) => {
    raw.prepare('INSERT INTO roles(id,name,code,permissions,is_system) VALUES(?,?,?,?,0)').run(901 + i, `Role ${name}`, name === 'admin' ? 'admin' : `role_${name}`, permissions)
    raw.prepare("INSERT INTO users(id,username,name,password,role_id,permissions,is_active,organization_id,must_change_password) VALUES(?,?,?,'x',?,'{}',1,?,0)").run(901 + i, name, name, 901 + i, org)
    raw.prepare("INSERT INTO user_sessions(user_id,token_hash,device_name,device_tz,expires_at,last_seen_at) VALUES(?,?,'Test','Asia/Phnom_Penh','2099-01-01T00:00:00.000Z',datetime('now'))").run(901 + i, createHash('sha256').update(name).digest('hex'))
  })
  return ask
}

async function check(edits) {
  const ask = await shop(edits), admin = await ask('admin', LIST), list = JSON.parse(admin.text)
  assert.equal(admin.status, 200)
  // Everything in the answer, by name: a new field or column has to be thought about here, for it goes past the cost wall.
  assert.deepEqual(Object.keys(list).sort(), ['buckets', 'format', 'groupRows', 'hash', 'page', 'pageIds', 'rows', 'version'])
  assert.deepEqual(list.rows, ROWS, 'id, name, brand, category, barcode and sku, and nothing else')
  assert.ok(!/7\.77|Secret Supplier/.test(admin.text))
  for (const who of ['till', 'products', 'stock', 'sales', 'pictures']) {
    const own = await ask(who, LIST)
    assert.deepEqual(own, admin, `${who}: the administrator's list, text for text`)
    // A device that holds the emptied rows of before is sent the full ones, and then no more.
    assert.deepEqual(JSON.parse((await ask(who, `${LIST}&have=${oldHash(0, ROWS)}`)).text).rows, ROWS, `${who}: the emptied list is replaced`)
    const held = JSON.parse((await ask(who, `${LIST}&have=${list.hash}`)).text)
    assert.deepEqual([held.unchanged, held.rows], [true, undefined], `${who}: what is current is not sent again`)
  }
  // What the page does with the list: it asks for its finds by id, in its own order.
  for (const [who, surface] of [['admin', ''], ['till', '&surface=pos'], ['products', ''], ['stock', '&surface=inventory'], ['pictures', ''], ['pictures', '&surface=pos']]) {
    const found = await ask(who, `/api/products/search?rankIds=3,1&rankTiers=23&page=1&pageSize=20${surface}`)
    assert.equal(found.status, 200, `${who}${surface}: ${found.text.slice(0, 200)}`)
    assert.deepEqual(JSON.parse(found.text).items.map((item) => item.id), [3, 1], `${who}${surface}: the finds, and no others`)
  }
  const choices = async (search) => JSON.parse((await ask('pictures', `/api/products/search?page=1&pageSize=20${search}`)).text).facets
  assert.deepEqual(await choices('&rankIds=3,1&rankTiers=23'), await choices(''), 'the choices of brands are those of the whole list, as with a typed text')
  assert.match(admin.type, /^application\/json/)
  assert.match(admin.cache, /private, no-store/)
  assert.equal((await ask('guest', LIST)).status, 403, 'an account that may not search products gets no list')
}

const FAULTS = {
  'the choices shrink to the finds': { 'routes/products.ts': [["search: '', rankIds: '', rankTiers: '' }", "search: '' }"]] },
  'a reader of pictures may not ask by id': { 'lib/productImageOnlyQuery.ts': [['...PLAIN_KEYS, ...RANKED_KEYS, ...gated', '...PLAIN_KEYS, ...gated']] },
  'the list goes through the cost wall': { 'routes/products.ts': [["return c.body(JSON.stringify(payload), 200, { 'Content-Type': 'application/json' })\n})\n\napp.get('/',", "return c.json(payload)\n})\n\napp.get('/',"]] },
  'the emptied list keeps its hash': { 'routes/products.ts': [['${SEARCH_INDEX_FORMAT}:all:${page}', '${SEARCH_INDEX_FORMAT}:${page}']] },
  'a cost is in the list': { 'routes/products.ts': [['text(row.barcode), text(row.sku)])', 'text(row.barcode), text(row.sku), 7.77])']] },
}

;(async () => {
  await check()
  console.log('PASS everyone who may search products gets the whole search list, and a device replaces the emptied one')
  for (const [name, edits] of Object.entries(FAULTS)) {
    await assert.rejects(check(edits), assert.AssertionError, `planted fault not found: ${name}`)
    console.log(`PASS found: ${name}`)
  }
})().catch((error) => { console.error(error); process.exit(1) })
