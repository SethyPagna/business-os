// Products for a person who may see only pictures, with read switch list_walk: the plain list takes its order from the kept index walk. The role must never see more
// than with the switch off, so every answer is compared byte for byte, status and error codes too, through the real routes.
//
//   1. No right, all eight, each alone, each missing: the plain list (both sorts, page 2, last page, past the end, the opening), every filter the role may and may not use, a typed
//      text. Every one of the 256 mixes: the plain list and the opening. ALL_MIXES=1 asks every list of every mix (about ten minutes).
//   2. No row holds a field its rights do not give.
//   3. After a new product, a rename, a removal and a running promotion, and with another role asking before and after.
//   4. Controls: the till's kept order used for this role, the projection forgotten, a filtered list answered from the plain order.
//
// Run: node scripts/test-image-only-list-walk-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const { createInvApp, person } = require('./harness/inv-app.cjs')

const NAMES = ['Rose Serum', 'rose serum', ' Rose Serum ', 'Aloe Gel', 'ក្រែមលាបមុខ', 'ក្រែមលាបមុខ ', 'សាប៊ូ', 'Éclat', 'éclat', 'Zinc', 'Balm', 'Mask', '😀 Kit', 'Ｗide', 'Cream']
const RIGHTS = ['price', 'wholesale', 'barcode', 'category', 'brand', 'stock', 'batches', 'branch_stock']
const COUNT = 80
const WALK = /INDEXED BY idx_products_list_order WHERE is_active = 1 AND parent_id IS NULL/

const roleWith = (bits, id = 300 + bits) => person(id, 'employee', { products_image_only: true, ...Object.fromEntries(RIGHTS.filter((_, i) => bits & (1 << i)).map((right) => [`products_image_only_show_${right}`, true])) })
const ADMIN = person(71, 'admin', { all: true })

function seed(raw, seedStockFixture) {
  seedStockFixture(raw.db, () => {
    const insert = raw.db.prepare(`INSERT INTO products(id,name,sku,barcode,brand,category,stock_quantity,low_stock_threshold,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active,parent_id,discount_enabled,discount_type,discount_percent,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,3,9.5,38000,4,16000,?,?,?,'percent',10,?,?)`)
    for (let id = 1; id <= COUNT; id += 1) {
      const name = id % 19 === 0 ? '' : id % 3 === 0 ? NAMES[id % NAMES.length] : `${NAMES[id % NAMES.length]} ${id % 9}`
      const active = id % 13 === 0 ? 0 : 1, stock = active ? id % 5 : 0, created = `2026-09-${String(1 + (id % 7)).padStart(2, '0')} 08:00:00`
      insert.run(id, name, `SKU${id}`, `88500000${id}`, ['Alpha', 'Beta', null][id % 3], ['Face', 'Lip', 'មុខ', null][id % 4], stock, active, id % 17 === 0 ? id - 1 : null, id % 23 === 0 ? 1 : 0, created, created)
      raw.db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,?)').run(id, stock)
    }
  })
}

const PLAIN = (sort) => [`search?page=1&pageSize=7&sort=${sort}`, `search?page=2&pageSize=7&sort=${sort}`, `search?page=LAST&pageSize=7&sort=${sort}`, `search?page=99&pageSize=7&sort=${sort}`]
const LISTS = [
  ...PLAIN('name_asc'), ...PLAIN('name_desc'),
  'search?surface=products&pageSize=50', 'bootstrap?page=1&pageSize=7', 'bootstrap?page=1&pageSize=7&metadata=0',
  'search?page=1&pageSize=7&brand=Alpha', 'search?page=1&pageSize=7&category=Face', 'search?page=1&pageSize=7&stockState=out', 'search?page=1&pageSize=7&stockState=all',
  'search?page=1&pageSize=7&startDate=2026-09-01&endDate=2026-09-30', 'search?page=1&pageSize=7&query=rose', 'search?page=1&pageSize=7&query=cream', 'search?page=1&pageSize=7&query=885000001',
  'search?page=1&pageSize=7&sort=created_desc', 'search?page=1&pageSize=7&initial=R', 'search?page=abc', 'bootstrap?page=1&pageSize=7&query=rose',
]
const FILTERED = /brand=|category=|stockState=out|startDate=|query=|sort=created|initial=|page=abc/

const answer = async (app, list) => app.get(`/api/products/${list}`)
const flat = (response) => `${response.status} ${response.text}`
async function resolve(app, list) {
  if (!list.includes('LAST')) return list
  const first = (await answer(app, list.replace('LAST', '1'))).json
  return list.replace('LAST', String(first.totalPages))
}
/** Both states, nothing kept between them: off, then on (ranked), then on again (kept). */
async function compare(app, list, check) {
  app.setSwitch('list_walk', 'off'); app.clearCaches()
  const off = await answer(app, list)
  app.setSwitch('list_walk', 'on'); app.clearCaches()
  const mark = app.mark()
  const first = await answer(app, list)
  const walked = app.since(mark).some((sql) => WALK.test(sql))
  const kept = await answer(app, list)
  assert.equal(flat(first), flat(off), `${list}: ranked`)
  assert.equal(flat(kept), flat(off), `${list}: kept`)
  if (check) check(off)
  return { off, walked }
}

function world(sourceEdits = {}) {
  return createInvApp({ sourceEdits, mount: { '/api/products': 'routes/products.ts' }, seed })
}

async function main() {
  const app = world()
  const { computeImageOnlyVisibleFields } = app.load('lib/productWrites.ts')
  const only = (role) => (response) => {
    if (response.status !== 200) return
    const allowed = new Set(computeImageOnlyVisibleFields(JSON.parse(role.permissions)))
    for (const item of response.json.items) for (const key of Object.keys(item)) assert.ok(allowed.has(key), `a row holds ${key} without the right`)
  }

  let asked = 0, walks = 0
  const every = (1 << RIGHTS.length) - 1
  const asking = process.env.ALL_MIXES ? Array.from({ length: every + 1 }, (_, bits) => bits) : [0, every, ...RIGHTS.flatMap((_, i) => [1 << i, every ^ (1 << i)])]
  for (const bits of asking) {
    const role = roleWith(bits)
    app.setUser(role)
    for (const template of LISTS) {
      const list = await resolve(app, template)
      const { off, walked } = await compare(app, list, only(role))
      asked += 1
      if (walked) walks += 1
      if (FILTERED.test(list)) assert.ok(!walked, `${list}: a filtered or typed list keeps its statement`)
      if (!FILTERED.test(list) && off.status === 200) assert.ok(walked, `${list}: the plain list is walked`)
    }
  }
  assert.ok(walks >= asking.length * 8)
  console.log(`ok  ${asking.length} mixes of rights, ${asked} lists: same bytes, status and codes with the switch on and off; no field without its right`)

  // Every mix after every other with nothing cleared: what one role left in a cache never reaches the next.
  const shared = ['search?page=1&pageSize=7&sort=name_asc', 'bootstrap?page=1&pageSize=7']
  const mixes = Array.from({ length: 1 << RIGHTS.length }, (_, bits) => roleWith(bits))
  const alone = []
  app.setSwitch('list_walk', 'off')
  for (const role of mixes) { app.setUser(role); app.clearCaches(); for (const list of shared) alone.push(flat(await answer(app, list))) }
  app.setSwitch('list_walk', 'on'); app.clearCaches()
  let next = 0
  for (const role of mixes) { app.setUser(role); for (const list of shared) assert.equal(flat(await answer(app, list)), alone[next++], `${role.permissions} ${list}: after other roles`) }
  for (let i = mixes.length - 1; i >= 0; i -= 1) { app.setUser(mixes[i]); for (let j = 0; j < shared.length; j += 1) assert.equal(flat(await answer(app, shared[j])), alone[i * shared.length + j], `${mixes[i].permissions} ${shared[j]}: after other roles, in reverse`) }
  console.log('ok  every mix after every other, nothing cleared: each gets its own answer')

  // 3. changes, with nothing cleared, and another role before and after
  const full = roleWith((1 << RIGHTS.length) - 1)
  const plain = ['search?page=1&pageSize=50&sort=name_asc', 'search?page=2&pageSize=7&sort=name_desc', 'bootstrap?page=1&pageSize=7']
  const till = 'search?page=1&pageSize=24&sort=name_asc&surface=pos&branchId=1'
  app.setSwitch('catalog_ranked_scope', 'on')
  const askAs = async (user, list, state) => { app.setUser(user); app.setSwitch('list_walk', state); return answer(app, list) }
  const sweep = async (label) => {
    const tillOn = await askAs(ADMIN, till, 'on')
    const seen = []
    for (const list of plain) seen.push(flat(await askAs(full, list, 'on')))
    const tillAfter = await askAs(ADMIN, till, 'on')
    for (let i = 0; i < plain.length; i += 1) assert.equal(seen[i], flat(await askAs(full, plain[i], 'off')), `${label}: ${plain[i]}`)
    app.clearCaches()
    const tillOff = await askAs(ADMIN, till, 'off')
    assert.equal(flat(tillOn), flat(tillOff), `${label}: the till before`)
    assert.equal(flat(tillAfter), flat(tillOff), `${label}: the till after`)
    app.setSwitch('list_walk', 'on')
    for (const list of plain) await askAs(full, list, 'on')
    await askAs(ADMIN, till, 'on')
  }
  await sweep('as seeded')
  const changes = [
    ['a new product', () => app.raw.db.prepare("INSERT INTO products(id,name,stock_quantity,selling_price_usd,is_active,created_at,updated_at) VALUES(900,'Aaa new',1,2,1,'2026-09-09 08:00:00','2026-09-09 08:00:00')").run()],
    ['a rename', () => app.raw.db.prepare("UPDATE products SET name='Zzz renamed' WHERE id=900").run()],
    // Products 5, 10 and 15 are seeded with no stock: only such a product can be removed.
    ['a removal', () => app.raw.db.prepare('UPDATE products SET is_active=0 WHERE id IN (5,10,15)').run()],
    ['a promotion running', () => app.raw.db.prepare("INSERT INTO promotion_rules(id,title,rule_type,percent_off,scope_type,brand,is_active) VALUES(900,'Now','percent_off',10,'brand','Beta',1)").run()],
    ['a discount switched on', () => app.raw.db.prepare("UPDATE products SET discount_enabled=1, discount_type='percent', discount_percent=50 WHERE id IN (8,11)").run()],
  ]
  // The catalogue's guards refuse a bare write: each change is made as the seed is.
  for (const [label, change] of changes) { app.seedStockFixture(app.raw.db, change); await sweep(label) }
  console.log('ok  after a new product, a rename, a removal, a promotion and a discount; the till before and after keeps its own list')

  // 4. controls, each against the unchanged app's answer (a new app takes over the Cache API, so the references are read first)
  const promotion = "INSERT INTO promotion_rules(id,title,rule_type,percent_off,scope_type,brand,is_active) VALUES(900,'Now','percent_off',10,'brand','Beta',1)"
  const role = roleWith(0b00011000)
  const probes = ['search?page=1&pageSize=24&sort=name_asc', 'search?page=1&pageSize=24&sort=name_asc&brand=Alpha']
  const reference = world()
  reference.raw.db.prepare(promotion).run()
  reference.setUser(role)
  const expected = []
  for (const list of probes) expected.push(flat(await answer(reference, list)))
  const faults = {
    "the till's kept order used for this role": { 'lib/productListOrder.ts': [
      ['return (read.plain ? PLAIN_ORDERS : ORDERS)[read.familyOrderSql] ?? null', "return ORDERS[(read.plain ? 'family_promoted DESC, ' : '') + read.familyOrderSql] ?? null"],
      ["  url.searchParams.set('rk_promo', promotedKey(read))\n", '']] },
    'a filtered list answered from the plain order': {
      'routes/products.ts': [['const plain = !query.query && !query.category && !query.brand && !query.stockState && !received.receivedFrom && !received.receivedTo', 'const plain = true']],
      'lib/productListOrder.ts': [["  if (read.whereSql.replace(/\\s+/g, ' ').trim() !== 'WHERE p.is_active = 1') return null\n", '']] },
    'the projection forgotten': { 'routes/products.ts': [['items: payload.items.map((item) => restrictToImageOnlyFields(item as Record<string, unknown>, mergedPermissions)),', 'items: payload.items as Array<Record<string, unknown>>,']] },
  }
  for (const [label, edits] of Object.entries(faults)) {
    const wrong = world(edits)
    wrong.raw.db.prepare(promotion).run()
    wrong.setSwitch('catalog_ranked_scope', 'on'); wrong.setSwitch('list_walk', 'on')
    let caught = false
    for (let i = 0; i < probes.length; i += 1) {
      wrong.clearCaches()
      // The till asks first, then the role asks the plain list, then the probe.
      wrong.setUser(ADMIN); await answer(wrong, till)
      wrong.setUser(role); await answer(wrong, probes[0])
      if (flat(await answer(wrong, probes[i])) !== expected[i]) caught = true
    }
    assert.ok(caught, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label}`)
  }
  // A right missing in a key: the facets kept for brand and category must not answer a role that holds brand alone.
  const blind = world({ 'routes/products.ts': [
    ['fields.map(([key]) => key), statements])', 'query])'],
    ['&& Object.keys(cached).length === fields.length', ''],
  ] })
  blind.setSwitch('list_walk', 'on')
  blind.setUser(roleWith(0b00011000)); await answer(blind, probes[0])
  blind.setUser(roleWith(0b00010000))
  const leaked = (await answer(blind, probes[0])).json
  assert.ok(leaked.facets && leaked.facets.categories, 'control not caught: a right missing in a key')
  console.log('ok  control caught: a right missing in a key')
  console.log('PASS test-image-only-list-walk-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
