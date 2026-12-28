// Read switch list_walk through the real routes: GET /api/products/search and GET /api/products/bootstrap answer the same bytes with it on and off.
//
//   1. Every list a screen asks for (till grid with a branch, Products page, all sorts, page steps, filters, typed text, the till's opening with and without its lists), first answer and kept answer.
//   2. One kept order serves every screen, branch, page size and the till's opening; a kept answer ranks nothing.
//   3. Nothing old: after a new product, a rename, a price, a stock move, a category, a removal, a discount, a promotion rule and a branch switched off, the very next
//      answer is the one a fresh read gives. A discount that begins by the clock ends the kept order at that second.
//      A change no version announced (an import still running, a version not seen yet) and a new low-stock line are in it too.
//   4. The database raises the order's version itself (migration 0340): a price, a stock move, a photo or a cost keeps the order; a name, a parent, a removal, a discount, a category ends it, whoever
//      wrote it and whether or not a version was raised. Without that row the order is kept under the products version, with the same answers.
//   5. A database without the index answers as before, and says so in the log. While a backup is put back, every list is what the table holds at that moment.
//   6. Controls: a kept order that forgets the products version, which products are promoted, the stamp or the clock is caught.
//
// Run: node scripts/test-products-list-walk-route-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const { createInvApp } = require('./harness/inv-app.cjs')

const NAMES = ['Rose Serum', 'rose serum', ' Rose Serum ', 'Aloe Gel', 'ក្រែមលាបមុខ', 'ក្រែមលាបមុខ ', 'សាប៊ូ', 'Éclat', 'éclat', 'Zinc', 'Balm', 'Mask', '😀 Kit', 'Ｗide']
const RealDate = Date
const utcAt = (ms) => new RealDate(ms).toISOString().replace('T', ' ').slice(0, 19)
// The clock of the Worker stands still at one moment.
const clockAt = (ms) => { globalThis.Date = class extends RealDate { constructor(...args) { if (args.length) super(...args); else super(ms) } static now() { return ms } } }
const utc = (seconds) => new Date(Date.now() + seconds * 1000).toISOString().replace('T', ' ').slice(0, 19)

function world(sourceEdits = {}) {
  return createInvApp({
    sourceEdits,
    mount: { '/api/products': 'routes/products.ts', '/api/promotions': 'routes/promotions.ts', '/api/branches': 'routes/branches.ts' },
    seed(raw, seedStockFixture) {
      seedStockFixture(raw.db, () => {
        const insert = raw.db.prepare(`INSERT INTO products(id,name,sku,barcode,brand,category,stock_quantity,low_stock_threshold,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active,parent_id,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,3,9.5,38000,4,16000,?,?,?,?)`)
        for (let id = 1; id <= 90; id += 1) {
          const name = id % 19 === 0 ? '' : id % 3 === 0 ? NAMES[id % NAMES.length] : `${NAMES[id % NAMES.length]} ${id % 11}`
          const active = id % 13 === 0 ? 0 : 1, stock = active ? id % 5 : 0, created = `2026-09-${String(1 + (id % 7)).padStart(2, '0')} 08:00:00`
          insert.run(id, name, `SKU${id}`, `88500000${id}`, ['Alpha', 'Beta', null][id % 3], ['Face', 'Lip', 'មុខ', null][id % 4], stock, active, id % 17 === 0 ? id - 1 : null, created, created)
          raw.db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,?)').run(id, stock)
        }
      })
    },
  })
}

const LISTS = [
  'search?page=1&pageSize=24&sort=name_asc&surface=pos&branchId=1&include=branch_stock,images&familyMetadata=0', 'search?page=2&pageSize=24&sort=name_asc&surface=pos&branchId=1&include=branch_stock,images&familyMetadata=0',
  'search?page=1&pageSize=50&sort=created_desc&include=branch_stock,images,batches,tagged_lots', 'search?page=2&pageSize=10&sort=created_desc', 'search?page=9&pageSize=10&sort=name_asc', 'search?page=1&pageSize=20&sort=name_desc',
  'search?page=1&pageSize=20&sort=created_asc', 'search?page=1&pageSize=20&sort=name_asc&brand=Alpha', 'search?page=1&pageSize=20&sort=name_asc&stockState=low&branchId=1', 'search?page=1&pageSize=20&sort=name_asc&promo=promoted',
  'search?page=1&pageSize=20&query=serum', 'search?page=1&pageSize=20&query=88500000', 'bootstrap?page=1&pageSize=24&sort=name_asc&surface=pos&branchId=1&metadata=0', 'bootstrap?page=1&pageSize=24&sort=created_desc&surface=pos&metadata=1',
  'bootstrap?page=1&pageSize=24&query=rose&surface=pos&metadata=0',
]
const SORTED = /SELECT family_root_id FROM families ORDER BY/, WALK = /INDEXED BY idx_products_list_order WHERE is_active = 1 AND parent_id IS NULL AND name_key > ''/

async function main() {
  const app = world()
  app.setSwitch('catalog_ranked_scope', 'on')
  const url = (list) => `/api/products/${list}`
  // What a fresh read gives: the switch off, nothing kept, then everything kept is put back.
  const freshOf = (application) => async (list) => {
    const kept = new Map(application.cacheStore)
    application.setSwitch('list_walk', 'off')
    application.clearCaches()
    const answer = await application.get(url(list))
    application.clearCaches()
    for (const [key, value] of kept) application.cacheStore.set(key, value)
    application.setSwitch('list_walk', 'on')
    return answer
  }
  const fresh = freshOf(app)

  // 1. the same bytes
  app.setSwitch('list_walk', 'on')
  for (const list of LISTS) {
    const off = await fresh(list)
    assert.equal(off.status, 200, `${list}: ${off.text.slice(0, 200)}`)
    app.clearCaches()
    const first = await app.get(url(list)), kept = await app.get(url(list))
    assert.equal(first.text, off.text, `first answer of ${list}`)
    assert.equal(kept.text, off.text, `kept answer of ${list}`)
  }
  const sample = (await app.get(url(LISTS[0]))).json
  assert.ok(sample.total > 60 && sample.items.length >= 24)
  console.log(`ok  ${LISTS.length} lists: same bytes with the switch on and off, first and kept`)

  // 2. one kept order
  app.clearCaches()
  let mark = app.mark()
  await app.get(url(LISTS[0]))
  assert.equal(app.since(mark).filter((sql) => WALK.test(sql)).length, 1, 'the first list walks the index once')
  mark = app.mark()
  for (const list of [LISTS[1], 'search?page=1&pageSize=50&sort=name_asc', 'search?page=3&pageSize=10&sort=name_asc&branchId=2&surface=pos', 'bootstrap?page=1&pageSize=24&sort=name_asc&surface=pos&branchId=1&metadata=0']) await app.get(url(list))
  assert.equal(app.since(mark).filter((sql) => WALK.test(sql) || SORTED.test(sql)).length, 0, 'another page, page size, branch, screen and the till\'s opening use the kept order')
  mark = app.mark()
  await app.get(url('search?page=1&pageSize=24&sort=created_desc'))
  assert.equal(app.since(mark).filter((sql) => WALK.test(sql)).length, 1, 'newest first is another order')
  app.setUser(app.users.foreignOrg)
  mark = app.mark()
  const other = await app.get(url('search?page=1&pageSize=24&sort=name_asc'))
  assert.ok(other.status !== 200 || app.since(mark).filter((sql) => WALK.test(sql)).length === 1, 'another organisation keeps its own')
  app.setUser(app.users.admin)
  console.log('ok  one kept order serves the till, Products, every branch and page size, and the till\'s opening')

  // A rule of a thousandth of a cent rounds up to a cent for a till with the old rounding and to nothing for one with the finer rounding: the two tills never share one order.
  const fine = async (application, freshly) => {
    application.raw.db.prepare("INSERT INTO promotion_rules(id,title,rule_type,save_usd,scope_type,brand,is_active) VALUES(900,'Tiny','fixed_off',0.00001,'brand','Beta',1)").run()
    application.clearCaches()
    const coarseList = LISTS[0], fineList = `${LISTS[0]}&money_precision_version=1`
    const answers = [await application.get(url(coarseList)), await application.get(url(fineList)), await application.get(url(coarseList))]
    const right = [await freshly(coarseList), await freshly(fineList)]
    application.raw.db.prepare('DELETE FROM promotion_rules WHERE id = 900').run()
    application.clearCaches()
    assert.notEqual(right[0].text, right[1].text, 'the two tills see another order')
    return answers[0].text === right[0].text && answers[1].text === right[1].text && answers[2].text === right[0].text
  }
  assert.ok(await fine(app, fresh), 'a till with the finer rounding and one without each get their own order')
  console.log('ok  tills that round prices differently never share an order')

  // 3. nothing old. Each write is followed by the lists a till and the Products page ask for first.
  const WATCHED = [LISTS[0], LISTS[2], LISTS[12]]
  const nothingOld = async (app, fresh) => {
  const stock = (write) => app.seedStockFixture(app.raw.db, write)
  const bump = app.load('lib/cache.ts').bumpVersion
  const must = async (label, promise) => { const r = await promise; assert.ok(r.status >= 200 && r.status < 300, `${label}: ${r.status} ${r.text.slice(0, 200)}`); return r }
  // What a save writes and the version it raises; test-products-list-walk-native.cjs makes the same saves through the routes.
  const save = async (id, fields) => { stock(() => app.raw.db.prepare(`UPDATE products SET ${Object.keys(fields).map((key) => `${key} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(fields), id)); await bump(app.env, 'products') }
  let created
  const WRITES = {
    'a new product': async () => { created = (await must('create', app.send('POST', '/api/products', { name: 'Aaa New Cream', barcode: '7770001', selling_price_usd: 3, selling_price_khr: 12000 }))).json },
    'a rename': () => save(1, { name: 'Zzz Renamed' }),
    'a rename to a Khmer name': () => save(2, { name: 'កក ថ្មី' }),
    'a price': () => save(3, { selling_price_usd: 77.5 }),
    'a category and brand': () => save(4, { category: 'Hair', brand: 'Gamma' }),
    'a stock move': async () => { stock(() => { app.raw.db.prepare('UPDATE branch_stock SET quantity = 41 WHERE product_id = 5').run(); app.raw.db.prepare('UPDATE products SET stock_quantity = 41 WHERE id = 5').run() }); await bump(app.env, 'stock') },
    'a removed product': async () => { stock(() => { app.raw.db.prepare('UPDATE branch_stock SET quantity = 0 WHERE product_id = 6').run(); app.raw.db.prepare('UPDATE products SET stock_quantity = 0 WHERE id = 6').run() }); await save(6, { is_active: 0 }) },
    'a product with a discount': () => save(70, { discount_enabled: 1, discount_type: 'percent', discount_percent: 15 }),
    'a promotion rule': async () => { app.raw.db.prepare("INSERT INTO promotion_rules(title,rule_type,percent_off,scope_type,brand,is_active) VALUES('Beta week','percent_off',5,'brand','Beta',1)").run(); await bump(app.env, 'promotions') },
    'the rule ended': async () => { app.raw.db.prepare('UPDATE promotion_rules SET is_active = 0').run(); await bump(app.env, 'promotions') },
    'a branch switched off': async () => { app.raw.db.prepare('UPDATE branches SET is_active = 0 WHERE id = 2').run(); await bump(app.env, 'branches') },
  }
  app.clearCaches()
  const seen = []
  for (const [label, write] of Object.entries(WRITES)) {
    for (const list of WATCHED) await app.get(url(list))
    await write()
    const answers = []
    for (const list of WATCHED) {
      const now = await app.get(url(list)), right = await fresh(list)
      assert.equal(now.text, right.text, `after ${label}: ${list}`)
      answers.push(now.text)
    }
    seen.push(answers.join('\n'))
  }
  assert.ok(created && JSON.stringify(created).includes('Aaa New Cream'))
  const moved = seen.filter((answer, index) => index === 0 || answer !== seen[index - 1]).length
  assert.ok(moved >= seen.length - 1, `the writes are visible in what is compared (${moved} of ${seen.length})`)
  return Object.keys(WRITES).length
  }
  const kinds = await nothingOld(app, fresh)
  console.log(`ok  ${kinds} kinds of change are in the very next answer of the till, its opening and Products`)

  const begins = async (application, freshly, id = 71, announced = true) => {
    await application.get(url(LISTS[0]))
    application.raw.db.prepare("UPDATE products SET discount_enabled = 1, discount_type = 'percent', discount_percent = 20, discount_starts_at = ? WHERE id = ?").run(utc(2), id)
    if (announced) await application.load('lib/cache.ts').bumpVersion(application.env, 'products')
    const before = await application.get(url(LISTS[0]))
    await new Promise((resolve) => setTimeout(resolve, 2600))
    const after = await application.get(url(LISTS[0]))
    return { moved: before.text !== after.text, right: after.text === (await freshly(LISTS[0])).text }
  }
  assert.deepEqual(await begins(app, fresh), { moved: true, right: true }, 'a discount that begins by the clock moves its product to the front at that second')
  assert.deepEqual(await begins(app, fresh, 22, false), { moved: true, right: true }, 'and one that an import wrote without raising a version')
  console.log('ok  a discount that begins by the clock ends the kept order')

  // The clock, to the part of a second: a list ranked in the last second of a discount, and one whose ranking runs while a discount begins. Neither is kept as it is.
  const lastSecond = async (application, freshly, slow) => {
    const at = Math.ceil(RealDate.now() / 1000) * 1000 + 5000, { batch } = application.env.DB
    const save = (value) => application.raw.db.prepare(`UPDATE products SET discount_enabled = 1, discount_type = 'percent', discount_percent = 20, discount_starts_at = ?, discount_ends_at = ? WHERE id = 74`).run(...(slow ? [value, null] : [null, value]))
    save(utcAt(at))
    try {
      clockAt(at + (slow ? -500 : 270))
      application.clearCaches()
      if (slow) application.env.DB.batch = async (statements) => { const answers = await batch(statements); if (statements.some((one) => WALK.test(one.sql))) clockAt(at + 400); return answers }
      const within = await application.get(url(LISTS[0]))
      application.env.DB.batch = batch
      clockAt(at + 3000)
      const later = await application.get(url(LISTS[0])), truth = await freshly(LISTS[0])
      assert.notEqual(within.text, truth.text, 'the discount moves the list')
      return later.text === truth.text
    } finally { application.env.DB.batch = batch; globalThis.Date = RealDate; application.raw.db.exec('UPDATE products SET discount_enabled = 0, discount_starts_at = NULL, discount_ends_at = NULL WHERE id = 74') }
  }
  assert.ok(await lastSecond(app, fresh, false), 'a discount that ends by the clock gives its place back')
  assert.ok(await lastSecond(app, fresh, true), 'a discount that begins while the list is ranked is in front at the next request')
  console.log('ok  a list ranked in the last second of a discount, or while one begins, is not kept past that moment')

  // A write that lands between two reads of one request is in the next list.
  const between = async (application, freshly) => {
    const right = [], { batch, prepare } = application.env.DB
    const rename = (id, name) => application.raw.db.prepare('UPDATE products SET name = ? WHERE id = ?').run(name, id)
    let done = false
    const once = (id, name) => { if (!done) { done = true; rename(id, name) } }
    const PLANTS = {
      'after the order': () => { application.env.DB.batch = async (statements) => { const answers = await batch(statements); if (statements.some((one) => WALK.test(one.sql))) once(20, 'Aac planted'); return answers } },
      'before the page rows': () => { application.env.DB.prepare = (text) => { if (/AS starts/.test(text)) once(21, 'Aad planted'); return prepare(text) } },
    }
    for (const plant of Object.values(PLANTS)) {
      application.clearCaches()
      done = false
      plant()
      await application.get(url(LISTS[0]))
      Object.assign(application.env.DB, { batch, prepare })
      assert.ok(done, 'the write landed inside the request')
      right.push((await application.get(url(LISTS[0]))).text === (await freshly(LISTS[0])).text)
    }
    return right.every(Boolean)
  }
  assert.ok(await between(app, fresh), 'a write inside a request is in the next list')
  console.log('ok  a write that lands between two reads of one request is in the next list')

  // A kept order that the versions do not know to be old: a product written by an import that is still running, and a family that is gone. Every list and the till's opening show the truth at once.
  const unannounced = async (application, freshly, stamped = true) => {
    const right = []
    const step = async (write) => {
      for (const list of WATCHED) await application.get(url(list))
      application.seedStockFixture(application.raw.db, write)
      for (const list of WATCHED) right.push((await application.get(url(list))).text === (await freshly(list)).text)
    }
    await step(() => application.raw.db.exec("INSERT INTO products(name,brand,selling_price_usd,is_active,created_at,updated_at) VALUES(' Aa Import Row','Alpha',2,1,'2026-12-01 08:00:00','2026-12-01 08:00:00')"))
    const [first] = application.raw.db.prepare("SELECT id FROM products WHERE is_active = 1 AND name_key > '' AND stock_quantity = 0 AND name_key IN (SELECT name_key FROM products GROUP BY name_key HAVING COUNT(*) = 1) ORDER BY name_key LIMIT 1").all()
    await step(() => application.raw.db.prepare('UPDATE products SET is_active = 0 WHERE id = ?').run(first.id))
    if (!stamped) return right.every(Boolean)
    await step(() => application.raw.db.prepare('UPDATE products SET is_active = 1 WHERE id = ?').run(first.id))
    await step(() => application.raw.db.exec("UPDATE products SET name = '  Aab by an import' WHERE id = 7"))
    await step(() => application.raw.db.exec('UPDATE products SET parent_id = 7 WHERE id = 8'))
    await step(() => application.raw.db.exec("UPDATE products SET created_at = '2026-12-20 08:00:00' WHERE id = 9"))
    await step(() => application.raw.db.exec("UPDATE products SET discount_enabled = 1, discount_type = 'fixed', discount_amount_usd = 1 WHERE id = 10"))
    await step(() => application.raw.db.exec('UPDATE products SET discount_enabled = 0 WHERE id = 10'))
    await step(() => application.raw.db.exec("INSERT INTO promotion_rules(id,title,rule_type,percent_off,scope_type,category,is_active) VALUES(9501,'Lip week','percent_off',5,'category','Lip',1)"))
    await step(() => application.raw.db.exec("UPDATE products SET category = 'Lip', categories = NULL WHERE id = 11"))
    await step(() => application.raw.db.exec('DELETE FROM promotion_rules WHERE id = 9501'))
    return right.every(Boolean)
  }
  assert.ok(await unannounced(app, fresh), 'a change no version announced is in the next list')
  console.log('ok  11 kinds of change by a running import are noticed without any version')

  // What cannot move a product keeps the order, whatever versions it raises.
  const keeps = async (application) => {
    application.clearCaches()
    await application.get(url(LISTS[0]))
    const answers = []
    for (const fields of [{ selling_price_usd: 3.21 }, { cost_price_usd: 1.5 }, { image_path: 'x.webp' }, { barcode: '123' }, { name: application.raw.db.prepare('SELECT name FROM products WHERE id = 12').get().name, selling_price_khr: 9000 }]) {
      application.seedStockFixture(application.raw.db, () => application.raw.db.prepare(`UPDATE products SET ${Object.keys(fields).map((key) => `${key} = ?`).join(', ')} WHERE id = 12`).run(...Object.values(fields)))
      await application.load('lib/cache.ts').bumpVersion(application.env, 'products')
      const mark = application.mark(), now = await application.get(url(LISTS[0]))
      answers.push(application.since(mark).filter((sql) => WALK.test(sql) || SORTED.test(sql)).length)
      assert.equal(now.status, 200)
    }
    return answers
  }
  assert.deepEqual(await keeps(app), [0, 0, 0, 0, 0], 'a price, a cost, a photo, a barcode and a save that repeats the name rank nothing')
  assert.equal((await app.get(url(LISTS[0]))).text, (await fresh(LISTS[0])).text)
  console.log('ok  a price, a cost, a photo and a barcode keep the order')

  // The low-stock line is a setting: raising it is in the next Low list of the till's opening and of the grid.
  const lowLine = async (application, freshly, versionsRead = /promotions/) => {
    const LOW = ['bootstrap?page=1&pageSize=24&sort=name_asc&surface=pos&branchId=1&stockState=low&metadata=0', 'search?page=1&pageSize=24&sort=name_asc&surface=pos&branchId=1&stockState=low']
    const line = async (value) => {
      for (const [key, text] of [['low_stock_threshold_mode', 'global'], ['low_stock_threshold_default', value]]) application.raw.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(text))
      await application.load('lib/cache.ts').bumpVersion(application.env, 'settings')
      application.load('lib/lowStockSettings.ts').invalidateLowStockConfigMemo() // as POST /api/settings does
    }
    await line(1)
    const before = []
    for (const list of LOW) before.push((await application.get(url(list))).json.total)
    await line(4)
    const right = []
    for (const [index, list] of LOW.entries()) { const now = await application.get(url(list)), truth = await freshly(list); assert.ok(truth.json.total > before[index], `the line matters: ${before[index]} then ${truth.json.total}`); right.push(now.text === truth.text) }
    // A line saved while a list is being read, and set back afterwards: the list read in between is not kept as the old line's list.
    for (const list of LOW) for (const [from, to] of [[1, 4], [4, 1]]) {
      await line(from)
      application.clearCaches()
      const kv = application.env.CACHE.get
      let saved = false
      application.env.CACHE.get = async (key) => {
        const value = await kv(key)
        if (versionsRead.test(key) && !saved) { saved = true; await new Promise((resolve) => setTimeout(resolve, 5)); await line(to) }
        return value
      }
      await application.get(url(list))
      application.env.CACHE.get = kv
      await line(from)
      const now = await application.get(url(list)), truth = await freshly(list)
      if (!list.startsWith('bootstrap')) assert.ok(saved, 'the save landed inside the request')
      right.push(now.text === truth.text)
    }
    return right.every(Boolean)
  }
  assert.ok(await lowLine(app, fresh), 'the new line is in the next Low list')
  console.log('ok  a new low-stock line is in the next Low list of the grid and of the opening')
  // The kept page of the older path (no ranked scope) has the same rule, and reads the line once.
  const paged = world()
  assert.ok(await lowLine(paged, freshOf(paged), /stock/), 'the new line is in the next Low list of the older path')
  paged.clearCaches(); paged.load('lib/lowStockSettings.ts').invalidateLowStockConfigMemo()
  const from = paged.mark()
  await paged.get(url('search?page=1&pageSize=24&sort=name_asc&surface=pos&branchId=1&stockState=low'))
  assert.equal(paged.since(from).filter((sql) => /FROM settings WHERE key IN/.test(sql)).length, 1, 'the older path reads the low-stock line once')
  console.log('ok  the older path keeps a Low list for the line it was filtered with')

  // 5. no index
  app.raw.db.exec('DROP INDEX idx_products_list_order')
  app.clearCaches()
  const said = [], error = console.error
  console.error = (...args) => said.push(args.join(' '))
  let without
  try { without = await app.get(url(LISTS[0])) } finally { console.error = error }
  assert.equal(without.text, (await fresh(LISTS[0])).text)
  assert.equal(said.filter((line) => /list order by index failed/.test(line)).length, 1)
  console.log('ok  without the index the list is ranked as before, and the log says so')

  // A database without the stamp's row (a world of its own: two worlds share one Cache API).
  const unstamped = world()
  unstamped.setSwitch('catalog_ranked_scope', 'on'); unstamped.setSwitch('list_walk', 'on')
  unstamped.raw.db.exec("DELETE FROM system_flags WHERE key = 'product_list_stamp'")
  assert.equal(await nothingOld(unstamped, freshOf(unstamped)), kinds)
  assert.ok(await unannounced(unstamped, freshOf(unstamped), false), 'a new product and a family that is gone')
  assert.deepEqual(await keeps(unstamped), [1, 1, 1, 1, 1], 'each save ranks again')
  console.log(`ok  without the stamp: the same ${kinds} kinds of change, a new product and a family that is gone; a price ranks again`)

  // A backup is put back: the products are gone and come back in parts, not in the order of their ids, and a till asks in between.
  const restoring = async (application, freshly) => {
    const { db } = application.raw, right = []
    const ask = async () => { for (const list of [LISTS[0], LISTS[2]]) right.push((await application.get(url(list))).text === (await freshly(list)).text) }
    // Without stock, because a product with stock is never deleted here.
    application.seedStockFixture(db, () => db.exec('UPDATE branch_stock SET quantity = 0; UPDATE products SET stock_quantity = 0'))
    application.clearCaches()
    await ask()
    const rows = db.prepare('SELECT * FROM products ORDER BY id DESC').all(), columns = Object.keys(rows[0])
    application.seedStockFixture(db, () => {
      db.prepare("INSERT OR REPLACE INTO system_flags(key,value) VALUES('maintenance',?)").run(JSON.stringify({ mode: 'restore', phase: 'deleting' }))
      db.exec('DELETE FROM branch_stock; DELETE FROM products')
    })
    await ask()
    const back = db.prepare(`INSERT INTO products(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`)
    for (const part of [rows.slice(0, 40), rows.slice(40, 70), rows.slice(70)]) {
      application.seedStockFixture(db, () => { for (const row of part) back.run(...columns.map((column) => row[column])) })
      await ask(); await ask()
    }
    db.exec("DELETE FROM system_flags WHERE key = 'maintenance'")
    await ask(); await ask()
    return right.every(Boolean)
  }
  for (const stamped of [true, false]) {
    const restored = world()
    restored.setSwitch('catalog_ranked_scope', 'on'); restored.setSwitch('list_walk', 'on')
    if (!stamped) restored.raw.db.exec("DELETE FROM system_flags WHERE key = 'product_list_stamp'")
    assert.ok(await restoring(restored, freshOf(restored)), `a list read during a restore ${stamped ? 'with' : 'without'} the stamp`)
  }
  console.log('ok  while a backup is put back, every list is what the table holds')

  // 6. controls
  const CONTROLS = {
    'the kept order forgets the products version': { 'lib/rankedScope.ts': [["cacheKeyRequest(url.toString(), scope.versions, scope.identity)", "cacheKeyRequest(url.toString(), 'v', scope.identity)"]] },
    'the kept order forgets which products are promoted': { 'lib/productListOrder.ts': [["url.searchParams.set('rk_promo', promotedKey(read))", 'void promotedKey']] },
    'the kept order does not prove itself': { 'routes/products.ts': [['proof !== null && proof === ranked.proof && new Set(rows.map((row) => row.__family_root_id)).size === pageKeys().length', 'true']] },
    'a Low list forgets the low-stock line': { 'routes/products.ts': [[':line:${line.enabled ? 1 : 0}:${line.mode}:${line.threshold}`', '`']] },
    'a Low list is filtered with a second read of the line': { 'routes/products.ts': [['options.lowStock ?? loadLowStockConfig(env)', 'loadLowStockConfig(env)']] },
    'a stamped order takes the next beginning from an older read': { 'routes/products.ts': [['const edge = stamped ? null : readPromotionEdge(scope, nextEdge)', 'const edge = readPromotionEdge(scope, nextEdge)']] },
    'a restore does not count': { 'lib/productListOrder.ts': [["WHERE key = 'product_list_stamp' AND NOT ${IN_RESTORE}", "WHERE key = 'product_list_stamp'"]] },
    'a restore does not count without the stamp': { 'lib/productListOrder.ts': [['CASE WHEN ${IN_RESTORE} THEN NULL', 'CASE WHEN 0 THEN NULL']] },
    'an order that nothing proves is kept': { 'lib/rankedScope.ts': [['if (key && window.proof !== null) {', 'if (key) {']], 'routes/products.ts': [['proof !== null && proof === ranked.proof', 'proof === ranked.proof']] },
    'the last second of a discount is forgotten': { 'lib/rankedScope.ts': [["${dayBoundSql('discount_ends_at', 'over')} >= datetime", "${dayBoundSql('discount_ends_at', 'over')} > datetime"]] },
    'the edge has a clock of its own': { 'routes/products.ts': [["typeof promoNow === 'string' ? new Date(`${promoNow.replace(' ', 'T')}Z`) : undefined", 'undefined']] },
    'the stamp is read after the order': { 'routes/products.ts': [['    return walked ?? {', '    if (walked) walked.proof = await readListProof(opts.db, stamped)\n    return walked ?? {']] },
    'the kept order forgets the clock': { 'lib/rankedScope.ts': [["return entry.edgeAt === null || (typeof entry.edgeAt === 'string' && now < utcDate(entry.edgeAt))", 'return true']] },
  }
  for (const [label, edits] of Object.entries(CONTROLS)) {
    const wrong = world(edits)
    wrong.setSwitch('catalog_ranked_scope', 'on'); wrong.setSwitch('list_walk', 'on')
    let caught
    if (/products version|without the stamp/.test(label)) wrong.raw.db.exec("DELETE FROM system_flags WHERE key = 'product_list_stamp'")
    if (/promoted/.test(label)) caught = !(await fine(wrong, freshOf(wrong)))
    else if (/restore|nothing proves/.test(label)) caught = !(await restoring(wrong, freshOf(wrong)))
    else if (/last second|clock of its own/.test(label)) caught = !(await lastSecond(wrong, freshOf(wrong), /own/.test(label)))
    else if (/after the order/.test(label)) caught = !(await between(wrong, freshOf(wrong)))
    else if (/prove itself/.test(label)) caught = !(await unannounced(wrong, freshOf(wrong)))
    else if (/Low list/.test(label)) caught = !(await lowLine(wrong, freshOf(wrong)))
    else if (/older read/.test(label)) caught = !(await begins(wrong, freshOf(wrong), 22, false)).right
    else if (/clock/.test(label)) caught = !(await begins(wrong, freshOf(wrong))).right
    else {
      // The first list learns that the shop has no stamp; the second is kept under the products version.
      await wrong.get(url(LISTS[0]))
      wrong.clearCaches()
      await wrong.get(url(LISTS[0]))
      wrong.raw.db.prepare("UPDATE products SET name = 'Aaa moved' WHERE id = 1").run()
      await wrong.load('lib/cache.ts').bumpVersion(wrong.env, 'products')
      const old = await wrong.get(url(LISTS[0]))
      wrong.clearCaches()
      caught = old.text !== (await wrong.get(url(LISTS[0]))).text
    }
    assert.ok(caught, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label}`)
  }
  console.log('PASS test-products-list-walk-route-pure')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
