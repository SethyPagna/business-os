'use strict'
// Products -> Conflicts -> missing details and category names (owner A277), through the REAL products route over a real migrated SQLite
// and a stand-in for the shop's bucket. Every name, brand and category is invented.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const stored = new Map()
let version = 0
const bucket = {
  head: async (key) => (stored.has(key) ? { etag: stored.get(key).etag } : null),
  get: async (key) => (stored.has(key) ? { etag: stored.get(key).etag, text: async () => stored.get(key).body } : null),
  put: async (key, body) => { stored.set(key, { body, etag: `v${++version}` }) },
  delete: async (key) => { stored.delete(key) },
}

const role = (grants) => ({ id: 31, username: 'staff', name: 'Staff', role_code: 'staff', role_permissions: JSON.stringify(grants), permissions: '{}' })
const admin = { id: 7, username: 'admin', name: 'Admin', role_code: 'admin', permissions: JSON.stringify({ all: true }) }
const manager = role({ products: true, 'products:manage_lookups': true, 'products:merge_duplicates': true, 'products:edit': true })

const h = createProductsRouteHarness({ user: admin, env: { ASSETS: bucket } })
const real = h.load('lib/permissions.ts')
h.setActionTier((...args) => real.getActionTier(...args))
const lib = h.load('lib/productFillDetails.ts')
const db = h.raw.db

const AT = '2026-12-01T00:00:00.000Z'
let nextId = 0
const insert = db.prepare(`INSERT INTO products(id,name,brand,brands,brand_compact,category,categories,unit,unit_normalized,barcode,is_active,is_group,parent_id,stock_quantity,selling_price_usd,updated_at)
  VALUES(?,?,?,?,?,?,?,?,?,?,1,0,null,0,1,?)`)
const add = (name, { brand = null, category = null, categories = category, unit = 'pcs', barcode = String(900000 + nextId) } = {}) => {
  const id = ++nextId
  insert.run(id, name, brand, brand, brand ? brand.toLowerCase() : null, category, categories, unit, unit, barcode, AT)
  return id
}
const ids = {}
seedStockFixture(db, () => {
  for (let i = 0; i < 4; i++) add(`Velta Lip Balm ${i}`, { brand: 'Velta', category: 'Balms', unit: 'tube' })
  ids.noUnit = add('Velta Lip Balm Mini', { brand: 'Velta', category: 'Balms', unit: '' })
  ids.noBarcode = add('Orrin Soap', { brand: 'Orrin', category: 'Soap', barcode: null })
  ids.blankBarcode = add('Orrin Soap Two', { brand: 'Orrin', category: 'Soap', barcode: '   ' })
  ids.zeros = add('Orrin Soap Three', { brand: 'Orrin', category: 'Soap', barcode: '000' })
  ids.all = add('Velta Lip Balm New', { unit: '', barcode: '0' })
  ids.noBrand = add('Orrin Soap Four', { category: 'Soap' })
  ids.oldA = add('Night cream one', { brand: 'Velta', category: 'Creams' })
  ids.oldB = add('Night cream two', { brand: 'Velta', category: 'Creams', categories: 'Creams||Gifts' })
  ids.mixed = add('Body wash', { brand: 'Orrin', category: 'Care' })
  ids.stays = add('Care candle', { brand: 'Orrin', category: 'Care' })
})

const get = async (user = admin) => { h.setUser(user); return (await h.request('GET', '/data-gaps/missing')) }
const call = async (method, path, body, user = admin) => { h.setUser(user); return h.request(method, path, body) }
const fill = (items, user = admin, step_id) => call('POST', '/data-gaps/fill', { items, ...(step_id ? { step_id } : {}) }, user)
const load = (lines, user = admin) => call('POST', '/data-gaps/proposals', lines, user)
const columns = 'brand, brands, brand_compact, category, categories, unit, unit_normalized, barcode'
const row = (id) => db.prepare(`SELECT ${columns} FROM products WHERE id = ?`).get(id)
const everything = () => db.prepare(`SELECT id, ${columns} FROM products ORDER BY id`).all()
const history = () => db.prepare('SELECT id, label, undo_payload, redo_payload FROM action_history ORDER BY id').all()
const actor = { id: 7, name: 'Admin' }
const replay = (direction, record) => lib.replayProductFill(h.db, actor, direction, JSON.parse(record.undo_payload))

let failed = 0
async function check(name, fn) {
  try { await fn(); console.log('PASS ' + name) } catch (error) { failed++; console.error('FAIL ' + name, error.stack || error.message) }
}
let list
const byId = (id) => list.products.find((p) => p.id === id)
const refresh = async () => { const res = await get(); assert.equal(res.status, 200, JSON.stringify(res.json)); list = res.json; return list }
const count = (where) => db.prepare(`SELECT COUNT(*) n FROM products WHERE is_active = 1 AND ${where}`).get().n

;(async () => {
  await check('unit and barcode are listed; a barcode of only zeros or blanks counts as none and is never proposed', async () => {
    await refresh()
    assert.deepEqual(byId(ids.noUnit).need, ['unit'])
    assert.deepEqual(byId(ids.noUnit).unit, { value: 'tube', source: 'learned' })
    for (const id of [ids.noBarcode, ids.blankBarcode, ids.zeros]) assert.deepEqual(byId(id).need, ['barcode'], String(id))
    assert.deepEqual(byId(ids.all).need, ['brand', 'category', 'unit', 'barcode'])
    assert.ok(!('barcode' in byId(ids.zeros)), 'no barcode proposal exists')
    assert.ok(list.units.includes('tube'))
  })

  await check('each chip equals a plain count', async () => {
    const of = (field) => list.products.filter((p) => p.need.includes(field)).length
    assert.equal(of('brand'), count("trim(COALESCE(brand,'')) = ''"))
    assert.equal(of('category'), count("trim(COALESCE(category,'')) = ''"))
    assert.equal(of('unit'), count("trim(COALESCE(unit,'')) = ''"))
    assert.equal(of('barcode'), count("trim(trim(COALESCE(barcode,'')), '0') = ''"))
  })

  await check('a "no barcode" mark takes the product off while it holds that barcode', async () => {
    const res = await call('POST', '/data-gaps/marks', { product_id: ids.noBarcode, mark: 'no_barcode', set: true })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    await refresh()
    assert.equal(byId(ids.noBarcode), undefined)
  })

  const proposals = [
    { id: ids.all, brand: 'Kestrel', brand_sure: false, brand_new: true, category: 'Balms', category_sure: true, note: 'invented' },
    { id: ids.noBrand, brand: 'Orrin', brand_sure: true },
  ]
  const names = [
    [ids.oldA, 'Creams', 'Skin - Creams', 'sure', ''],
    [ids.oldB, 'Creams', 'Skin - Creams', 'sure', ''],
    [ids.mixed, 'Care', 'Body - Cleansing', 'unsure', 'the name is not clear'],
  ]

  await check('only an administrator loads or removes proposals', async () => {
    assert.equal((await load(proposals, manager)).status, 403)
    assert.equal((await call('DELETE', '/data-gaps/proposals', undefined, manager)).status, 403)
    assert.equal(stored.size, 0)
  })

  await check('a file is checked strictly and nothing is stored from a refused one', async () => {
    const line = { id: ids.noBrand, brand: 'Orrin' }
    for (const [body, code] of [
      [{}, 'proposals_invalid'], [[], 'proposals_invalid'], [[{ ...line, price: 1 }], 'proposals_invalid'],
      [[{ id: 'x', brand: 'Orrin' }], 'proposals_invalid'], [[{ id: ids.noBrand, brand: 'a||b' }], 'proposals_invalid'],
      [[{ id: ids.noBrand, brand: 'a'.repeat(201) }], 'proposals_invalid'], [[{ id: ids.noBrand, brand_sure: 'yes' }], 'proposals_invalid'],
      [[line, line], 'proposals_invalid'], [[[ids.oldA, 'Creams', 'Balms', 'maybe', '']], 'proposals_invalid'],
      [[[ids.oldA, 'Creams', 'Balms', 'sure']], 'proposals_invalid'], [[line, [ids.oldA, 'Creams', 'Balms', 'sure', '']], 'proposals_invalid'],
      [[{ id: 999999, brand: 'Orrin' }], 'proposals_unknown_products'],
      [Array.from({ length: 5001 }, (_, i) => ({ id: i + 1, brand: 'Orrin' })), 'proposals_too_many'],
    ]) {
      const res = await load(body)
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80))
      assert.equal(res.json.code, code, JSON.stringify(body).slice(0, 80))
    }
    assert.equal(stored.size, 0)
  })

  await check('both forms are kept in one private object, outside uploads and settings, and win over the rule', async () => {
    const settings = db.prepare('SELECT COUNT(*) n FROM settings').get().n
    assert.equal((await load(proposals)).status, 200)
    const res = await load(names)
    assert.deepEqual([res.json.loaded, res.json.fill, res.json.names], [3, 2, 3], JSON.stringify(res.json))
    assert.deepEqual([...stored.keys()], ['private/product-proposals.json'])
    assert.equal(db.prepare('SELECT COUNT(*) n FROM settings').get().n, settings)
    await refresh()
    assert.deepEqual(list.proposals, { fill: 2, names: 3 })
    assert.deepEqual(byId(ids.all).brand, { value: 'Kestrel', source: 'stored', sure: false, is_new: true })
    assert.deepEqual(byId(ids.all).category, { value: 'Balms', source: 'stored', sure: true })
    assert.deepEqual(byId(ids.noBrand).brand, { value: 'Orrin', source: 'stored', sure: true })
    assert.deepEqual(list.names.map((c) => [c.id, c.from, c.to, c.sure]), [
      [ids.oldA, 'Creams', 'Skin - Creams', true], [ids.oldB, 'Creams', 'Skin - Creams', true], [ids.mixed, 'Care', 'Body - Cleansing', false]])
    assert.deepEqual(list.name_counts, { Creams: 2, Care: 2 })
  })

  await check('a proposal counts only while the product still has the old value', async () => {
    db.prepare("UPDATE products SET category = 'Edited', categories = 'Edited' WHERE id = ?").run(ids.oldA)
    db.prepare("UPDATE products SET brand = 'Edited', brands = 'Edited' WHERE id = ?").run(ids.noBrand)
    await refresh()
    assert.ok(!list.names.some((c) => c.id === ids.oldA))
    assert.equal(byId(ids.noBrand), undefined)
    const res = await fill([{ id: ids.oldA, category: 'Skin - Creams', from: 'Creams' }, { id: ids.noBrand, brand: 'Orrin', updated_at: AT }])
    assert.equal(res.json.filled, 0, JSON.stringify(res.json))
    assert.deepEqual(res.json.skipped.map((s) => s.reason), ['changed', 'has_value'])
    assert.equal(row(ids.oldA).category, 'Edited')
    db.prepare("UPDATE products SET category = 'Creams', categories = 'Creams' WHERE id = ?").run(ids.oldA)
    db.prepare('UPDATE products SET brand = NULL, brands = NULL WHERE id = ?').run(ids.noBrand)
  })

  await check('removing the proposals leaves the rule', async () => {
    assert.equal((await call('DELETE', '/data-gaps/proposals')).status, 200)
    await refresh()
    assert.equal(stored.size, 0)
    assert.equal(list.proposals, null)
    assert.equal(list.names.length, 0)
    assert.notEqual(byId(ids.all).brand?.source, 'stored')
  })

  await check('a new category name writes category and categories only, keeps the other members, and undoes exactly', async () => {
    const before = everything()
    const res = await fill([{ id: ids.oldA, category: 'Skin - Creams', from: 'Creams' }, { id: ids.oldB, category: 'Skin - Creams', from: 'Creams' }])
    assert.equal(res.json.filled, 2, JSON.stringify(res.json))
    assert.deepEqual([row(ids.oldB).category, row(ids.oldB).categories], ['Skin - Creams', 'Skin - Creams||Gifts'])
    assert.equal(row(ids.oldB).brand, 'Velta')
    const record = history().at(-1)
    assert.equal(record.label, 'Changed the category of 2 products')
    await replay('undo', record)
    assert.deepEqual(everything(), before)
  })

  await check('an old name saved with a space at its end still moves, and Undo gives the space back', async () => {
    let spaced
    seedStockFixture(db, () => { spaced = add('Spaced gel', { brand: 'Velta', category: 'Gels ' }) })
    assert.equal((await load([[spaced, 'Gels ', 'Skin - Gels', 'sure', '']])).status, 200)
    await refresh()
    assert.deepEqual(list.names.map((c) => [c.id, c.from]), [[spaced, 'Gels']])
    const res = await fill([{ id: spaced, category: 'Skin - Gels', from: 'Gels' }])
    assert.equal(res.json.filled, 1, JSON.stringify(res.json))
    assert.deepEqual([row(spaced).category, row(spaced).categories], ['Skin - Gels', 'Skin - Gels'])
    await replay('undo', history().at(-1))
    assert.deepEqual([row(spaced).category, row(spaced).categories], ['Gels ', 'Gels '])
    assert.equal((await call('DELETE', '/data-gaps/proposals')).status, 200)
  })

  await check('one press fills several fields of one product and undoes to exactly what was there', async () => {
    const before = everything()
    const res = await fill([{ id: ids.all, brand: 'Velta', category: 'Balms', unit: 'tube', barcode: '8850001', updated_at: AT }])
    assert.equal(res.json.filled, 1, JSON.stringify(res.json))
    assert.deepEqual({ ...row(ids.all) }, { brand: 'Velta', brands: 'Velta', brand_compact: 'velta', category: 'Balms', categories: 'Balms', unit: 'tube', unit_normalized: 'tube', barcode: '8850001' })
    await replay('undo', history().at(-1))
    assert.deepEqual(everything(), before)
    assert.equal(row(ids.all).barcode, '0')
  })

  await check('a filled field stays; zeros are refused as a barcode; a barcode needs products edit', async () => {
    const before = everything()
    assert.equal((await fill([{ id: ids.noBarcode, barcode: '000', updated_at: AT }])).status, 400)
    const res = await fill([{ id: ids.noUnit, unit: 'jar', barcode: '8850002', updated_at: AT }])
    assert.deepEqual([res.json.filled, res.json.skipped[0].reason], [0, 'has_value'])
    const noEdit = role({ products: true, 'products:manage_lookups': true, 'products:edit': false })
    assert.equal((await fill([{ id: ids.zeros, barcode: '8850003', updated_at: AT }], noEdit)).status, 403)
    assert.equal((await fill([{ id: ids.noUnit, unit: 'tube', updated_at: AT }], role({ products: 'review' }))).status, 403)
    assert.deepEqual(everything(), before)
  })

  await check('"right as it is" takes the field off the lists, can be undone, and needs the same right as a save', async () => {
    assert.equal((await call('POST', '/data-gaps/dismiss', { id: ids.all, fields: ['brand'] }, role({ products: 'review' }))).status, 403)
    assert.equal((await call('POST', '/data-gaps/dismiss', { id: ids.all, fields: ['barcode'] })).status, 400)
    const res = await call('POST', '/data-gaps/dismiss', { id: ids.all, fields: ['brand', 'unit'] })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    await refresh()
    assert.deepEqual(byId(ids.all).need, ['category', 'barcode'])
    const record = history().at(-1)
    assert.equal(record.id, res.json.action_history_id)
    await replay('undo', record)
    await refresh()
    assert.deepEqual(byId(ids.all).need, ['brand', 'category', 'unit', 'barcode'])
    await replay('redo', record)
    await refresh()
    assert.deepEqual(byId(ids.all).need, ['category', 'barcode'])
  })

  const many = []
  seedStockFixture(db, () => { for (let i = 0; i < 2000; i++) many.push(add(`Bulk item ${i}`, { brand: 'Velta', category: i % 2 ? 'Old one' : 'Old two' })) })
  const items = many.map((id, i) => ({ id, category: 'New name', from: i % 2 ? 'Old one' : 'Old two' }))
  let step = 0
  const made = []
  const send = async (list) => {
    const res = await fill(list, admin, step)
    step = res.json.action_history_id
    if (step && !made.includes(step)) made.push(step)
    return res
  }
  const stepRecords = () => history().filter((record) => made.includes(record.id))

  await check('2,000 products in batches are one press in records of about 250; a cut keeps whole batches and pressing again goes on', async () => {
    for (let at = 0; at < 500; at += 50) {
      const res = await send(items.slice(at, at + 50))
      assert.equal(res.json.filled, 50, JSON.stringify(res.json).slice(0, 200))
    }
    const batch = h.db.batch
    h.db.batch = async () => { throw new Error('the connection is gone') }
    assert.equal((await fill(items.slice(500, 550), admin, step)).status, 500)
    h.db.batch = batch
    assert.equal(count("category = 'New name'"), 500, 'whole batches only')
    const again = await fill(items.slice(450, 500), admin, step)
    assert.deepEqual([again.json.filled, again.json.action_history_id], [0, step], 'what is done is not done twice')
    for (let at = 500; at < 2000; at += 50) await send(items.slice(at, at + 50))
    assert.equal(count("category = 'New name'"), 2000)
    const sizes = stepRecords().map((record) => {
      const rows = JSON.parse(record.undo_payload).rows.length
      assert.equal(record.redo_payload, record.undo_payload)
      assert.equal(record.label, `Changed the category of ${rows} products`)
      return { rows, bytes: Buffer.byteLength(record.undo_payload) }
    })
    console.log('records:', sizes.map((size) => `${size.rows}/${size.bytes}`).join(' '))
    assert.equal(sizes.reduce((sum, size) => sum + size.rows, 0), 2000)
    assert.ok(sizes.length >= 6 && sizes.every((size) => size.bytes <= lib.PRODUCT_STEP_MAX_BYTES + 1000))
  })

  await check('Undo brings every one of the 2,000 back, Redo applies them again', async () => {
    for (const record of stepRecords().reverse()) await replay('undo', record)
    assert.equal(count("category = 'New name'"), 0)
    assert.equal(count("category = 'Old one' AND categories = 'Old one'"), 1000)
    assert.equal(count("category = 'Old two' AND categories = 'Old two'"), 1000)
    for (const record of stepRecords()) await replay('redo', record)
    assert.equal(count("category = 'New name'"), 2000)
  })

  await check('a full record takes no more rows, and another account never adds to it', async () => {
    const extra = []
    seedStockFixture(db, () => { for (let i = 0; i < 2; i++) extra.push(add(`Extra ${i}`, { brand: 'Velta', category: 'Old one' })) })
    db.prepare("UPDATE action_history SET undo_payload = json_set(undo_payload, '$.pad', ?) WHERE id = ?").run('x'.repeat(lib.PRODUCT_STEP_MAX_BYTES), step)
    const full = await fill([{ id: extra[0], category: 'New name', from: 'Old one' }], admin, step)
    assert.notEqual(full.json.action_history_id, step, 'a record stops before the D1 row limit')
    const other = await fill([{ id: extra[1], category: 'New name', from: 'Old one' }], manager, full.json.action_history_id)
    assert.notEqual(other.json.action_history_id, full.json.action_history_id)
  })

  await check('the read names the running and planned promotions that hold a category or brand by name', async () => {
    const rule = db.prepare(`INSERT INTO promotion_rules(title,rule_type,percent_off,scope_type,category,brand,product_ids,starts_at,ends_at,is_active) VALUES(?,'percent_off',?,?,?,?,'[1]',?,?,?)`)
    rule.run('Creams -20%', 20, 'category', 'Creams', null, null, null, 1)
    rule.run('Velta week', 10, 'brand', null, 'Velta', '2099-01-01', '2099-02-01', 1)
    rule.run('Ended', 10, 'category', 'Soap', null, '2020-01-01', '2020-02-01', 1)
    rule.run('Off', 10, 'category', 'Soap', null, null, null, 0)
    rule.run('No benefit', 0, 'category', 'Soap', null, null, null, 1)
    rule.run('By products', 10, 'products', null, null, null, null, 1)
    const rules = db.prepare('SELECT * FROM promotion_rules ORDER BY id').all()
    await refresh()
    assert.deepEqual(list.promotions, [{ title: 'Creams -20%', field: 'category', name: 'Creams' }, { title: 'Velta week', field: 'brand', name: 'Velta' }])
    assert.deepEqual(db.prepare('SELECT * FROM promotion_rules ORDER BY id').all(), rules, 'the promotions are only read')
  })

  if (failed) process.exit(1)
})()
