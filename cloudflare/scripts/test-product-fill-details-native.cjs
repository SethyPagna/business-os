'use strict'
// Products -> Conflicts -> no brand / no category (owner A196): the suggestion rules and the fill, through the REAL products route over a
// real migrated SQLite. All names and brands are invented.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const role = grants => ({ id: 31, username: 'staff', name: 'Staff', role_code: 'staff', role_permissions: JSON.stringify(grants), permissions: '{}' })
const admin = { id: 7, username: 'admin', name: 'Admin', role_code: 'admin', permissions: JSON.stringify({ all: true }) }

const h = createProductsRouteHarness({ user: admin })
const real = h.load('lib/permissions.ts')
h.setActionTier((...args) => real.getActionTier(...args))
const lib = h.load('lib/productFillDetails.ts')
const db = h.raw.db

let nextId = 0
// Every product has a barcode, so only brand and category are missing here (unit and barcode: test-product-missing-details-native.cjs).
const insert = db.prepare("INSERT INTO products(id,name,brand,brands,brand_compact,category,categories,barcode,is_active,is_group,parent_id,stock_quantity,selling_price_usd,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,'88' || ?1,1,0,null,0,1,?8)")
const add = (name, brand = null, category = null, extra = {}) => {
  const id = ++nextId
  insert.run(id, name, brand, extra.brands ?? brand, brand ? brand.toLowerCase().replace(/[^a-z0-9]/g, '') : null, category, extra.categories ?? null, '2026-12-01T00:00:00.000Z')
  return id
}
const ids = {}
seedStockFixture(db, () => {
  for (let i = 0; i < 3; i++) add(`Rare Beauty Blush ${i}`, 'Rare Beauty', 'Blush')
  add('Rare Beauty Blush 3', 'Rare Beauty', 'Blush')
  for (let i = 0; i < 3; i++) add(`Rare Lip Oil ${i}`, 'Rare Beauty', 'Lip Oil')
  add('Zorro Gloss', 'Mac', 'Lipstick'); add('Mac Matte 1', 'MAC', 'Lipstick'); add('Mac Matte 2', 'MAC', 'Lipstick'); add('Mac Matte 3', 'MAC', 'Lipstick')
  for (let i = 0; i < 3; i++) add(`Kérastase Serum ${i}`, 'Kérastase', 'Serum')
  add('Kerastase Serum 3', 'Kerastase', 'Serum')
  add('Dior Lip Glow', 'Dior', 'Lipstick'); add('Dior Addict Oil', 'Dior', 'Lip Oil')
  add('Miss Dior Eau', 'Dior', 'Perfume')
  add("d'Alba Mist 1", "d'Alba", 'Mist'); add("d'Alba Mist 2", "d'Alba", 'Mist'); add("d'Alba Mist 3", "d'Alba", 'Mist')
  add('Dolce & Gabbana Light', 'Dolce & Gabbana', 'Perfume')
  add('ONE/SIZE Powder', 'ONE/SIZE', 'Powder')
  add('ឡេ សម្អាត ស្បែក ១', 'Khmer Brand', 'Cleanser'); add('ឡេ សម្អាត ស្បែក ២', 'Khmer Brand', 'Cleanser'); add('ឡេ សម្អាត ស្បែក ៣', 'Khmer Brand', 'Cleanser')
  // targets with no brand
  ids.startRare = add('Rare Beauty Highlighter', null, 'Blush')
  ids.learnedRare = add('Rare Lip Oil New', null, 'Lip Oil')
  ids.macadamia = add('Macadamia Butter', null, 'Body')
  ids.mac = add('mac matte 9', null, 'Lipstick')
  ids.spelling = add('KERASTASE Elixir', null, 'Serum')
  ids.inside = add('Gift Set with Dior', null, 'Sets')
  ids.dg = add('D&G King', null, 'Perfume')
  ids.khmer = add('ឡេ សម្អាត ស្បែក ថ្មី', null, 'Cleanser')
  ids.slash = add('ONE/SIZE Setting Spray', null, 'Powder')
  ids.unknown = add('Mystery Thing', null, null)
  // targets with no category
  ids.catSame = add('Dior Lip Oil Refill', 'Dior', null)
  ids.catType = add('Zorro Blush Stick', 'Zorro', null)
  ids.catUnsure = add('Zorro Lip Thing', 'Zorro', null)
  ids.both = add('Rare Beauty Blush Mini', null, null)
  ids.inactiveNo = add('Inactive no brand', null, null)
  db.prepare('UPDATE products SET is_active = 0 WHERE id = ?').run(ids.inactiveNo)
  ids.parent = add('Parent no brand', null, null)
  db.prepare('UPDATE products SET is_group = 1, parent_id = 0 WHERE id = ?').run(ids.parent)
})

const get = async (path, user = admin) => { h.setUser(user); return h.request('GET', path) }
const post = async (body, user = admin) => { h.setUser(user); return h.request('POST', '/data-gaps/fill', body) }
const row = id => db.prepare('SELECT brand, brands, brand_compact, category, categories, updated_at FROM products WHERE id = ?').get(id)
const AT = '2026-12-01T00:00:00.000Z'

let failed = 0
async function check(name, fn) {
  try { await fn(); console.log('PASS ' + name) } catch (error) { failed++; console.error('FAIL ' + name, error.stack || error.message) }
}
let list
const byId = id => list.products.find(p => p.id === id)

;(async () => {
  await check('the list carries only active rows with a missing brand or category', async () => {
    const res = await get('/data-gaps/missing')
    assert.equal(res.status, 200, JSON.stringify(res.json))
    list = res.json
    const listed = list.products.map(p => p.id)
    for (const id of [ids.startRare, ids.learnedRare, ids.catSame, ids.both]) assert.ok(listed.includes(id), `lists ${id}`)
    assert.ok(!listed.includes(ids.inactiveNo) && !listed.includes(ids.parent), 'inactive and group parent are left out')
    assert.ok(!listed.includes(1), 'a complete product is not listed')
    assert.ok(list.brands.includes('Rare Beauty') && list.categories.includes('Blush'))
    assert.equal(byId(ids.startRare).updated_at, AT)
    assert.deepEqual(byId(ids.startRare).need, ['brand'])
    assert.deepEqual(byId(ids.both).need, ['brand', 'category'])
  })

  await check('brand (a): the name starts with a brand in use, accents and case ignored, at a word end', async () => {
    assert.deepEqual(byId(ids.startRare).brand, { value: 'Rare Beauty', source: 'start' })
    assert.deepEqual(byId(ids.mac).brand, { value: 'MAC', source: 'start' }, 'the spelling most products use')
    assert.deepEqual(byId(ids.spelling).brand, { value: 'Kérastase', source: 'start' })
    assert.deepEqual(byId(ids.slash).brand, { value: 'ONE/SIZE', source: 'start' })
  })

  await check('traps: Macadamia is not Mac, D&G is not d\'Alba, a brand inside the name is nothing, Khmer is read', async () => {
    assert.equal(byId(ids.macadamia).brand, null)
    assert.equal(byId(ids.dg).brand, null, '"&" counts, so d&g is not dalba')
    assert.equal(byId(ids.inside).brand, null)
    assert.deepEqual(byId(ids.khmer).brand, { value: 'Khmer Brand', source: 'learned' })
    assert.equal(byId(ids.unknown).brand, null)
  })

  await check('one stray product does not make a line a brand of its own; a very short brand needs a product of its own', async () => {
    const row = (id, name, brand) => ({ id, name, brand, brands: null, category: 'x', categories: null })
    const line = Array.from({ length: 36 }, (_, i) => row(i + 1, `Anessa Milk ${i}`, 'Shiseido'))
    const suggested = (rows, name) => lib.suggestMissingDetails([...rows, row(999, name, null)]).products[0].brand
    assert.deepEqual(suggested([...line, row(90, 'Anessa Gel', 'Anessa')], 'Anessa Spray'), { value: 'Shiseido', source: 'learned' }, '36 of 37 are the parent brand')
    assert.equal(suggested([...line.slice(0, 2), row(90, 'Anessa Gel', 'Anessa')], 'Anessa Spray'), null, 'unclear: a person decides')
    assert.deepEqual(suggested([row(1, 'Dior Rouge', 'Dior'), row(2, 'Dior Balm', 'Dior'), row(3, 'Dior Set', 'Gift')], 'Dior Lip'), { value: 'Dior', source: 'start' })
    assert.deepEqual(suggested([row(1, 'Lip Glow', 'Fenty')], 'Fenty Gloss'), { value: 'Fenty', source: 'start' }, 'a brand in use, no product starts with it yet')
    assert.equal(suggested([row(1, 'Mask', 'V')], 'V Neck Cream'), null, 'one letter, and no V product starts with it')
    assert.deepEqual(suggested([row(1, 'SK Essence', 'SK')], 'SK Cream'), { value: 'SK', source: 'start' })
  })

  await check('brand (b): words that belong to one brand in 95% of at least 3 products', async () => {
    assert.deepEqual(byId(ids.learnedRare).brand, { value: 'Rare Beauty', source: 'learned' })
    const rows = [
      { id: 1, name: 'Rare Night Cream', brand: 'Aaa', brands: null, category: 'x', categories: null },
      { id: 2, name: 'Rare Oud 1', brand: 'Bbb', brands: null, category: 'x', categories: null },
      { id: 3, name: 'Rare Oud 2', brand: 'Bbb', brands: null, category: 'x', categories: null },
      { id: 4, name: 'Rare Oud 3', brand: 'Bbb', brands: null, category: 'x', categories: null },
      { id: 5, name: 'Rare Glow', brand: null, brands: null, category: 'x', categories: null },
    ]
    assert.equal(lib.suggestMissingDetails(rows).products[0].brand, null, 'a fourth brand on the same word drops the share under 95%')
    const few = rows.slice(1, 3).concat({ id: 9, name: 'Rare Glow', brand: null, brands: null, category: 'x', categories: null })
    assert.equal(lib.suggestMissingDetails(few).products[0].brand, null, 'two products are not enough')
    const three = 'Zed Zed Zed'.split(' ').map((_, i) => ({ id: i + 1, name: `Sun Gel ${i}`, brand: 'Sol', brands: null, category: 'x', categories: null }))
    const short = lib.suggestMissingDetails(three.concat({ id: 9, name: 'Sun Lotion', brand: null, brands: null, category: 'x', categories: null }))
    assert.equal(short.products[0].brand, null, 'one word needs 4 letters')
  })

  await check('category: within the same brand first, then by type words over all brands, nothing below 80%', async () => {
    assert.deepEqual(byId(ids.catSame).category, { value: 'Lip Oil', source: 'learned' })
    assert.deepEqual(byId(ids.catType).category, { value: 'Blush', source: 'learned' })
    assert.equal(byId(ids.catUnsure).category, null)
    assert.deepEqual(byId(ids.both).category, { value: 'Blush', source: 'learned' }, 'uses the suggested brand')
  })

  await check('the list is refused for a role with Conflicts access off; the fill needs manage_lookups full', async () => {
    assert.equal((await get('/data-gaps/missing', role({ pos: true }))).status, 403)
    const before = row(ids.startRare)
    for (const user of [role({ products: 'review' }), role({ products: true, 'products:manage_lookups': false }), role({ pos: true })]) {
      const res = await post({ items: [{ id: ids.startRare, brand: 'Rare Beauty', updated_at: AT }] }, user)
      assert.equal(res.status, 403, user.role_permissions)
    }
    assert.deepEqual(row(ids.startRare), before)
  })

  await check('bad requests write nothing', async () => {
    for (const body of [
      {}, { items: [] }, { items: [{ id: ids.startRare, updated_at: AT }] },
      { items: [{ id: ids.startRare, brand: 'a||b', updated_at: AT }] },
      { items: [{ id: ids.startRare, brand: '  ', updated_at: AT }] },
      { items: [{ id: ids.startRare, barcode: '000', updated_at: AT }] },
      { items: [{ id: ids.startRare, brand: 'X', from: 'Blush', updated_at: AT }] },
      { items: [{ id: ids.startRare, category: 'Blush', from: 'Blush' }] },
      { items: [{ id: ids.startRare, brand: 'X', updated_at: AT }, { id: ids.startRare, category: 'Y', updated_at: AT }] },
      { items: [{ id: ids.startRare, brand: 'X', updated_at: AT }], step_id: 'one' },
      { items: Array.from({ length: 51 }, (_, i) => ({ id: i + 1, brand: 'X', updated_at: AT })) },
    ]) assert.equal((await post(body)).status, 400, JSON.stringify(body).slice(0, 80))
    assert.equal(db.prepare('SELECT COUNT(*) n FROM action_history').get().n, 0)
  })

  await check('fill writes brand, brands and brand_compact as the form does, skips and names a product changed meanwhile, and records audit and Undo', async () => {
    db.prepare("UPDATE products SET brand='Kept', brands='Kept', updated_at='2026-12-02T00:00:00.000Z' WHERE id = ?").run(ids.slash)
    db.prepare("UPDATE products SET updated_at='2026-12-03T00:00:00.000Z' WHERE id = ?").run(ids.macadamia)
    const res = await post({ items: [
      { id: ids.startRare, brand: 'Rare Beauty', updated_at: AT },
      { id: ids.spelling, brand: 'Kérastase', updated_at: AT },
      { id: ids.slash, brand: 'ONE/SIZE', updated_at: AT },
      { id: ids.macadamia, brand: 'MAC', updated_at: AT },
      { id: 99999, brand: 'MAC', updated_at: AT },
    ] })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.filled, 2)
    assert.deepEqual(res.json.skipped.map(s => [s.id, s.reason]), [[ids.slash, 'has_value'], [ids.macadamia, 'changed'], [99999, 'not_found']])
    assert.equal(res.json.skipped[0].name, 'ONE/SIZE Setting Spray')
    const done = row(ids.spelling)
    assert.deepEqual([done.brand, done.brands, done.brand_compact], ['Kérastase', 'Kérastase', 'kerastase'])
    assert.notEqual(done.updated_at, AT)
    assert.equal(row(ids.slash).brand, 'Kept')
    assert.equal(row(ids.macadamia).brand, null)
    const history = db.prepare('SELECT * FROM action_history').all()
    assert.equal(history.length, 1)
    assert.equal(history[0].reversible, 1)
    assert.equal(JSON.parse(history[0].undo_payload).applier, 'product.fill_details')
    const audit = db.prepare("SELECT * FROM audit_logs WHERE action = 'fill_details'").all()
    assert.equal(audit.length, 1)
    assert.equal(JSON.parse(audit[0].details).count, 2)
  })

  await check('Undo puts back exactly what was there, Redo re-applies, and a later edit keeps that product and names it', async () => {
    const actor = { id: 7, name: 'Admin' }
    const payload = JSON.parse(db.prepare('SELECT undo_payload FROM action_history').get().undo_payload)
    await lib.replayProductFill(h.db, actor, 'undo', payload)
    assert.deepEqual([row(ids.startRare).brand, row(ids.startRare).brands, row(ids.startRare).brand_compact], [null, null, null])
    assert.deepEqual((await lib.replayProductFill(h.db, actor, 'undo', payload)).kept, [], 'products already back are not reported')
    await lib.replayProductFill(h.db, actor, 'redo', payload)
    assert.equal(row(ids.startRare).brand, 'Rare Beauty')
    db.prepare("UPDATE products SET brand='Edited', brands='Edited' WHERE id = ?").run(ids.startRare)
    assert.equal((await lib.replayProductFill(h.db, actor, 'undo', payload)).kept.length, 1)
    assert.equal(row(ids.startRare).brand, 'Edited', 'the edited product stays')
    assert.equal(row(ids.spelling).brand, null, 'the others go back')
    assert.ok(db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action = 'fill_details'").get().n >= 3, 'each replay is audited')
  })

  await check('a category fill writes category and categories only and undoes to NULL', async () => {
    const res = await post({ items: [{ id: ids.catSame, category: 'Lip Oil', updated_at: AT }] })
    assert.equal(res.json.filled, 1, JSON.stringify(res.json))
    const done = row(ids.catSame)
    assert.deepEqual([done.category, done.categories, done.brand], ['Lip Oil', 'Lip Oil', 'Dior'])
    const payload = JSON.parse(db.prepare('SELECT undo_payload FROM action_history ORDER BY id DESC LIMIT 1').get().undo_payload)
    await lib.replayProductFill(h.db, { id: 7, name: 'Admin' }, 'undo', payload)
    assert.deepEqual([row(ids.catSame).category, row(ids.catSame).categories], [null, null])
  })

  await check('a fill of 50 stays inside the Free plan statement limit', async () => {
    const made = []
    seedStockFixture(db, () => { for (let i = 0; i < 50; i++) made.push(add(`Bulk ${i}`, null, null)) })
    let statements = 0
    const prepare = h.db.prepare
    const batch = h.db.batch
    h.db.prepare = sql => { statements++; return prepare(sql) }
    h.db.batch = items => { statements += items.length; return batch(items) }
    const res = await post({ items: made.map(id => ({ id, brand: 'Sol', updated_at: AT })) })
    h.db.prepare = prepare; h.db.batch = batch
    assert.equal(res.json.filled, 50, JSON.stringify(res.json))
    console.log('statements for 50 products:', statements)
    assert.ok(statements <= 12, `statements ${statements}`)
  })

  await check('the list counts every active product with no brand, for the chip', async () => {
    const res = await get('/data-gaps/missing')
    const expected = db.prepare("SELECT COUNT(*) n FROM products WHERE is_active=1 AND NOT (COALESCE(is_group,0)=1 AND COALESCE(parent_id,0)=0) AND trim(COALESCE(brand,''))='' AND trim(COALESCE(brands,''))=''").get().n
    assert.equal(res.json.products.filter(p => p.need.includes('brand')).length, expected)
  })

  await check('two spellings: groups fold accents, case, apostrophes and punctuation; the most used wins and a tie has no target', async () => {
    seedStockFixture(db, () => {
      for (const name of ['Lumière A', 'Lumière B', 'Lumière C']) add(name, 'Lumière')
      add('Lumiere D', 'Lumiere')
      add('L Ora A', "L'Ora"); add('L Ora B', 'L’Ora'); add('L Ora C', 'L’Ora')
      add('Vex 1', 'VEX'); add('Vex 2', 'VEX'); add('Vex 3', 'Vex')
      add('Tie 1', 'Nova.Co'); add('Tie 2', 'Nova Co')
      add('Multi', 'Other', null, { brands: 'Other||Lumiere' })
    })
    const res = await get('/data-gaps/missing')
    const group = first => res.json.brand_doubles.find(g => g.spellings.some(s => s.value === first))
    assert.deepEqual(group('Lumière'), { target: 'Lumière', spellings: [{ value: 'Lumière', count: 3 }, { value: 'Lumiere', count: 2 }] })
    assert.equal(group('L’Ora').target, 'L’Ora')
    assert.equal(group('VEX').target, 'VEX', 'capitals only')
    assert.equal(group('Nova Co').target, null, 'a tie is not chosen')
    assert.ok(!group('Rare Beauty'))
  })

  const spell = () => db.prepare("SELECT name, brand, brands, brand_compact FROM products WHERE name LIKE 'Lumi%' OR name='Multi' ORDER BY name").all()
  const merge = async (body, user = admin) => { h.setUser(user); return h.request('POST', '/data-gaps/merge-brands', body) }

  await check('open tills are told about the brand list too, after a merge and after its Undo', async () => {
    const read = (file) => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', file), 'utf8')
    const route = read('routes/products.ts').split("app.post('/data-gaps/merge-brands'")[1].split('\napp.')[0]
    assert.match(route, /broadcast\(c\.env, 'settings', BRAND_LIBRARY_CHANGED\)/)
    const undo = read('lib/undoAppliers.ts').split("'product.fill_details': {")[1].slice(0, 1200)
    assert.match(undo, /if \(payload\.library\) await announceChange\(ctx, 'settings', BRAND_LIBRARY_CHANGED\)/)
    assert.deepEqual(lib.BRAND_LIBRARY_CHANGED, { action: 'update', keys: ['product_brand_options', 'product_brand_color_map'] })
  })

  await check('merge needs manage_lookups and only merges spellings of one brand', async () => {
    const before = spell()
    assert.equal((await merge({ from: ['Lumiere'], to: 'Lumière' }, role({ products: 'review' }))).status, 403)
    for (const body of [{ from: ['Lumiere'], to: 'Rare Beauty' }, { from: [], to: 'Lumière' }, { from: ['Lumiere'], to: '' }, { from: ['Lumière'], to: 'Lumière' }, {}]) {
      assert.equal((await merge(body)).status, 400, JSON.stringify(body))
    }
    assert.deepEqual(spell(), before)
  })

  await check('merge rewrites brand, brands and the library in one go; Undo puts each old spelling back', async () => {
    db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('product_brand_options',?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify(['Lumiere', 'Lumière', 'VEX', 'Vex']))
    const library = () => db.prepare("SELECT value v FROM settings WHERE key='product_brand_options'").get().v
    const before = spell()
    const beforeLibrary = library()
    const res = await merge({ from: ['Lumiere'], to: 'Lumière' })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.products, 2)
    assert.deepEqual(spell().map(r => [r.name, r.brand, r.brands]), [
      ['Lumiere D', 'Lumière', 'Lumière'], ['Lumière A', 'Lumière', 'Lumière'], ['Lumière B', 'Lumière', 'Lumière'], ['Lumière C', 'Lumière', 'Lumière'],
      ['Multi', 'Other', 'Other||Lumière'],
    ])
    assert.deepEqual(JSON.parse(library()), ['Lumière', 'VEX'], 'the existing library path also keeps one spelling of each brand, ignoring case')
    assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='merge_brand_spellings'").get().n, 1)
    const history = db.prepare('SELECT * FROM action_history ORDER BY id DESC LIMIT 1').get()
    const payload = JSON.parse(history.undo_payload)
    await lib.replayProductFill(h.db, { id: 7, name: 'Admin' }, 'undo', payload)
    assert.deepEqual(spell(), before)
    assert.equal(library(), beforeLibrary)
    await lib.replayProductFill(h.db, { id: 7, name: 'Admin' }, 'redo', payload)
    assert.equal(spell()[0].brand, 'Lumière')
  })

  await check('a capitals-only group merges', async () => {
    const res = await merge({ from: ['Vex'], to: 'VEX' })
    assert.equal(res.json.products, 1, JSON.stringify(res.json))
    assert.equal(db.prepare("SELECT brand FROM products WHERE name='Vex 3'").get().brand, 'VEX')
    assert.deepEqual(JSON.parse(db.prepare("SELECT value v FROM settings WHERE key='product_brand_options'").get().v), ['Lumière', 'VEX'])
  })

  process.exit(failed ? 1 : 0)
})()
