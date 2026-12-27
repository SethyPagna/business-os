// Read switch website_list_walk through the real routes of the website: the opening, the menus and every list answer the same bytes with it on and off.
//
//   1. Every view, sort, filter, letter, promotion, single product, page step and page size, with the shop's settings (sold-out products hidden, prices hidden, no stock status): first answer, and the
//      answer made from the kept order.
//   2. One kept order serves the opening, every page and page size; the letters above a letter, a promotion or one product are the whole list's.
//   3. Nothing old: after a new product, a rename, a removal, a brand, a discount, a promotion rule or a setting, the next answer is the one a fresh read gives.
//   4. A body lives no longer than the order it was made from. Nothing is kept while a backup is put back. Without the index, and for typed text, the statements answer as before.
//   5. Controls: an order that forgets the version, a body that outlives its order, the letters of the narrowed list and a kept restore are each caught.
//
// Run: node scripts/test-website-list-route-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const { createInvApp } = require('./harness/inv-app.cjs')

const NAMES = ['Rose Serum', 'rose serum', ' Rose Serum ', 'Aloe Gel', 'ក្រែមលាបមុខ', 'ក្រែមលាបមុខ ', 'សាប៊ូ', 'Éclat', 'éclat', 'Zinc', 'Balm', 'Mask', '😀 Kit', 'Ｗide']
const BRANDS = ['Beta', 'beta ', 'Alpha', null, 'Éclat', 'ក្លិន', '', '3CE'], CATEGORIES = ['Face', 'face', 'Lip', 'មុខ', null]
const RealDate = Date
const clockAt = (ms) => { globalThis.Date = class extends RealDate { constructor(...args) { if (args.length) super(...args); else super(ms) } static now() { return ms } } }

function world(sourceEdits = {}) {
  const app = createInvApp({
    sourceEdits,
    mount: { '/api/portal': 'routes/portal.ts' },
    seed(raw, seedStockFixture) {
      seedStockFixture(raw.db, () => {
        const insert = raw.db.prepare(`INSERT INTO products(id,name,sku,barcode,brand,category,stock_quantity,low_stock_threshold,out_of_stock_threshold,selling_price_usd,selling_price_khr,is_active,parent_id,discount_enabled,discount_type,discount_percent)
          VALUES(?,?,?,?,?,?,?,3,?,?,?,?,?,?,'percent',?)`)
        for (let id = 1; id <= 130; id += 1) {
          const name = id % 29 === 0 ? '' : id % 3 === 0 ? NAMES[id % NAMES.length] : `${NAMES[id % NAMES.length]} ${id % 17}`
          const active = id % 13 === 0 ? 0 : 1, stock = active ? id % 5 : 0
          insert.run(id, name, `SKU${id}`, `88500000${id}`, BRANDS[id % BRANDS.length], CATEGORIES[id % CATEGORIES.length], stock, id % 2, [0, 1.5, 9.99, null, 20][id % 5], 4000, active, id % 17 === 0 ? id - 1 : null, id % 31 === 0 ? 1 : 0, id % 31 === 0 ? 10 : 0)
          if (stock) raw.db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,?)').run(id, 1 + (id % 2), stock)
        }
      })
      raw.db.exec("INSERT INTO promotion_rules(id,title,rule_type,percent_off,scope_type,brand,is_active) VALUES(1,'Beta week','percent_off',5,'brand','Beta',1)")
    },
  })
  app.setSwitch('website_list_walk', 'on')
  return app
}

const LISTS = [
  'bootstrap', 'catalog/products', 'catalog/meta', ...['', '&page=2', '&page=4', '&page=99', '&pageSize=10', '&pageSize=50&page=2'].map((rest) => `catalog/products/search?pageSize=24${rest}`.replace(/pageSize=24&pageSize/, 'pageSize')),
  ...['brand', 'category', 'all'].flatMap((view) => ['featured', 'name_asc', 'name_desc', 'price_asc', 'price_desc'].map((sort) => `catalog/products/search?pageSize=24&view=${view}&sort=${sort}`)),
  ...['brand=beta', 'brand=Beta,Alpha', 'brand=ក្លិន&sort=price_desc', 'category=Face', 'category=face,មុខ&view=all', 'brand=Beta&category=Lip', 'branchId=1', 'branchId=1,2', 'stockState=low_stock', 'stockState=in_stock,out_of_stock&branchId=2',
    'initial=B', 'initial=%C3%89&view=category', 'initial=B&brand=Beta', 'initial=Q', 'promo=promoted', 'promo=rule:1&page=2', 'promo=rule:9', 'productId=5', 'productId=13', 'initial=A&promo=promoted&branchId=1',
    'query=serum', 'query=rose&brand=Beta', 'query=zzzz', 'query=ក្រែម', 'query=88500000'].map((rest) => `catalog/products/search?pageSize=24&${rest}`),
]
const url = (list) => `/api/portal/${list}`
const WALK = /FROM products p INDEXED BY idx_products_(list_order|portal_\w+)\s[\s\S]*ORDER BY p\.name_key$/
const SORTED = /SELECT family_root_id FROM families|ORDER BY family_/
const KEPT = /\/__portal-edge\/body\/list\?/

async function answers(app, list) {
  const answer = await app.get(url(list))
  assert.equal(answer.status, 200, `${list}: ${answer.status} ${answer.text.slice(0, 200)}`)
  return answer.text
}
// What a fresh read gives: the switch off, nothing kept, then everything kept is put back.
async function fresh(app, list) {
  const kept = new Map(app.cacheStore)
  app.setSwitch('website_list_walk', 'off'); app.clearCaches()
  const text = await answers(app, list)
  app.clearCaches()
  for (const [key, value] of kept) app.cacheStore.set(key, value)
  app.setSwitch('website_list_walk', 'on')
  return text
}
const dropBodies = (app) => { for (const key of [...app.cacheStore.keys()]) if (!KEPT.test(key)) app.cacheStore.delete(key) }
const setting = (app, key, value) => app.raw.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
const bump = (app, name) => app.load('lib/cache.ts').bumpVersion(app.env, name)

async function main() {
  const app = world()
  const SETTINGS = { 'as usual': {}, 'sold out hidden': { customer_portal_show_out_of_stock_products: 'false' }, 'no prices': { customer_portal_show_out_of_stock_products: 'true', customer_portal_show_prices: 'false' }, 'no stock status': { customer_portal_show_prices: 'true', customer_portal_show_stock_status: 'false' } }
  let compared = 0
  const failed = [], say = console.error
  console.error = (...args) => { failed.push(args.join(' ')); say(...args) }
  for (const [label, settings] of Object.entries(SETTINGS)) {
    for (const [key, value] of Object.entries(settings)) setting(app, key, value)
    await bump(app, 'settings')
    app.clearCaches()
    const right = new Map()
    for (const list of LISTS) right.set(list, await fresh(app, list))
    for (const list of LISTS) { assert.equal(await answers(app, list), right.get(list), `${label}: ${list}`); compared += 1 }
    dropBodies(app)
    const mark = app.mark()
    for (const list of LISTS) assert.equal(await answers(app, list), right.get(list), `${label}, from the kept order: ${list}`)
    const again = app.since(mark)
    assert.equal(again.filter((sql) => WALK.test(sql)).length, 0, `${label}: a kept order is not read again`)
    assert.ok(again.filter((sql) => SORTED.test(sql)).length <= 6, 'only typed text is sorted by the database')
  }
  const sample = JSON.parse(await answers(app, LISTS[3]))
  assert.ok(sample.total > 70 && sample.items.length >= 24 && sample.initials.length >= 4)
  console.error = say
  assert.deepEqual(failed, [], 'no list fell back to its statement')
  console.log(`ok  ${compared} answers: same bytes with the switch on and off, first and from the kept order`)

  // 2
  app.clearCaches()
  let mark = app.mark()
  await answers(app, 'bootstrap')
  assert.equal(app.since(mark).filter((sql) => WALK.test(sql)).length, 1, 'the opening reads the order once')
  mark = app.mark()
  for (const list of LISTS.slice(3, 9)) await answers(app, list)
  assert.equal(app.since(mark).filter((sql) => WALK.test(sql) || SORTED.test(sql)).length, 0, 'every page and page size takes it from there')
  mark = app.mark()
  const letter = JSON.parse(await answers(app, 'catalog/products/search?pageSize=24&initial=B')), whole = JSON.parse(await answers(app, LISTS[3]))
  assert.equal(app.since(mark).filter((sql) => WALK.test(sql)).length, 1, 'a letter reads its own products')
  assert.deepEqual(letter.initials, whole.initials)
  assert.ok(letter.total < whole.total)
  console.log('ok  one order serves the opening, every page and page size; a letter keeps all letters')

  // 3
  const nothingOld = async (application) => {
    const WATCHED = ['bootstrap', 'catalog/products/search?pageSize=24', 'catalog/products/search?pageSize=24&page=2', 'catalog/products/search?pageSize=24&initial=B', 'catalog/products/search?pageSize=24&view=all&sort=price_desc']
    const { db } = application.raw, stock = (write) => application.seedStockFixture(db, write)
    const WRITES = {
      'a new product': ['products', () => db.exec("INSERT INTO products(id,name,brand,category,selling_price_usd,is_active) VALUES(900,'Aaa New','Aaa','Face',30,1)")],
      'a rename': ['products', () => db.exec("UPDATE products SET name = 'Aab Renamed' WHERE id = 1")],
      'another brand': ['products', () => db.exec("UPDATE products SET brand = 'Bold' WHERE id = 2")],
      'a removal': ['products', () => { for (const sql of ['UPDATE branch_stock SET quantity = 0 WHERE product_id = 3', 'UPDATE products SET stock_quantity = 0 WHERE id = 3', 'UPDATE products SET is_active = 0 WHERE id = 3']) stock(() => db.prepare(sql).run()) }],
      'a price': ['products', () => db.exec('UPDATE products SET selling_price_usd = 500 WHERE id = 4')],
      'a discount': ['products', () => db.exec("UPDATE products SET discount_enabled = 1, discount_type = 'percent', discount_percent = 20 WHERE id = 7")],
      'a promotion rule': ['products', () => db.exec("INSERT INTO promotion_rules(id,title,rule_type,percent_off,scope_type,category,is_active) VALUES(2,'Lip week','percent_off',5,'category','Lip',1)")],
      'the rule ended': ['products', () => db.exec('UPDATE promotion_rules SET is_active = 0 WHERE id = 2')],
      'sold-out products hidden': ['settings', () => setting(application, 'customer_portal_show_out_of_stock_products', 'false')],
      'and shown again': ['settings', () => setting(application, 'customer_portal_show_out_of_stock_products', 'true')],
    }
    const right = []
    const moved = []
    for (const [label, [version, write]] of Object.entries(WRITES)) {
      const before = []
      for (const list of WATCHED) before.push(await answers(application, list))
      if (label === 'a removal') write(); else stock(write)
      await bump(application, version)
      const now = []
      for (const list of WATCHED) { now.push(await answers(application, list)); right.push(now.at(-1) === await fresh(application, list)) }
      if (now.join() !== before.join()) moved.push(label)
    }
    assert.deepEqual(moved, Object.keys(WRITES), 'each write is visible in what is compared')
    return right.every(Boolean)
  }
  assert.ok(await nothingOld(app))
  console.log('ok  10 kinds of change are in the very next answer')

  // 4
  const lives = async (application) => {
    const start = Math.floor(RealDate.now() / 1000) * 1000, age = (put) => Number(/max-age=(\d+)/.exec(put.cacheControl)[1])
    try {
      clockAt(start); application.clearCaches()
      await answers(application, 'catalog/products/search?pageSize=24')
      clockAt(start + 200_000)
      const from = application.cachePuts.length
      await answers(application, 'catalog/products/search?pageSize=24&page=2')
      const puts = application.cachePuts.slice(from).filter((put) => /\/body\/search\?/.test(put.url))
      assert.equal(puts.length, 1)
      return age(puts[0])
    } finally { globalThis.Date = RealDate; application.clearCaches() }
  }
  assert.equal(await lives(app), 100, 'a page made from an order of 200 seconds lives the 100 that are left')

  const restoring = async (application) => {
    application.clearCaches()
    const { db } = application.raw
    application.seedStockFixture(db, () => db.prepare("INSERT OR REPLACE INTO system_flags(key,value) VALUES('maintenance',?)").run(JSON.stringify({ mode: 'restore', phase: 'deleting' })))
    const from = application.cachePuts.length
    for (const list of LISTS.slice(0, 5)) await answers(application, list)
    const puts = application.cachePuts.slice(from).filter((put) => /\/body\//.test(put.url)).length
    db.exec("DELETE FROM system_flags WHERE key = 'maintenance'")
    return puts
  }
  assert.equal(await restoring(app), 0, 'nothing is kept while a backup is put back')

  const said = [], { error } = console
  const right = await fresh(app, LISTS[0])
  app.raw.db.exec('DROP INDEX idx_products_list_order'); app.clearCaches()
  console.error = (...args) => said.push(args.join(' '))
  try { assert.equal(await answers(app, LISTS[0]), right) } finally { console.error = error }
  assert.equal(said.filter((line) => /list order by index failed/.test(line)).length, 1)
  console.log('ok  a body never outlives its order, a restore keeps nothing, and without the index the statement answers')

  // 5
  const letters = async (application) => (await answers(application, 'catalog/products/search?pageSize=24&initial=B')) === await fresh(application, 'catalog/products/search?pageSize=24&initial=B')
  const CONTROLS = {
    'an order that forgets the version': [[["'body', 'list', search, versions.body)", "'body', 'list', search, 'v')"]], nothingOld, false],
    'a body that outlives its order': [[['...lists.map((kept) => kept?.ttl ?? ttlSeconds)', '...lists.map(() => ttlSeconds)']], async (wrong) => (await lives(wrong)) === 100, false],
    'the letters of the narrowed list': [[['const whole = typed || !postFilterClauses.length ? ordered', 'const whole = typed || postFilterClauses ? ordered']], letters, false],
    'an order kept during a restore': [[['if (key && list && !maintenanceHeld)', 'if (key && list)']], async (wrong) => (await restoring(wrong)) === 0, false],
    'another page size takes another order': [[["&& name !== 'page' && name !== 'pageSize'", '']], async (wrong) => { await answers(wrong, LISTS[3]); const from = wrong.mark(); await answers(wrong, LISTS[7]); return !wrong.since(from).some((sql) => WALK.test(sql)) }, false],
  }
  for (const [label, [edits, check]] of Object.entries(CONTROLS)) {
    assert.equal(await check(world({ 'routes/portal.ts': edits })), false, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label}`)
  }
  console.log('PASS test-website-list-route-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
