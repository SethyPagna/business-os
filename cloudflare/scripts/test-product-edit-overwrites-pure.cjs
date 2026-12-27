// Silent overwrites the independent review of the field-by-field edit found, on the REAL routes over every migration:
// pictures, the discount and price groups, a waiting edit and fields it does not write, an older page's empty Undo.
// Run: node scripts/test-product-edit-overwrites-pure.cjs [case]
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const owner = { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' }
let h
h = createProductsRouteHarness({ user: owner, overrides: { '../lib/reviewGate': { maybeQueueForReview: (...args) => h.load('lib/reviewGate.ts').maybeQueueForReview(...args) } } })
const raw = h.raw
const reviews = h.load('routes/reviewQueue.ts').default
const run = (sql) => raw.prepare(sql).run({})
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const send = async (app, method, path, body) => {
  const res = await app.request(`http://local${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}
const put = (id, body) => send(h.app, 'PUT', `/${id}`, body)
const row = (id) => raw.prepare('SELECT * FROM products WHERE id=@id').get({ id })
const otherPerson = (id, set) => seedStockFixture(raw, () => run(`UPDATE products SET ${set}, updated_at='2026-12-27 11:00:00' WHERE id=${id}`))
const url = (name) => `https://cdn.example.test/${name}.jpg`
const pictures = (id) => raw.prepare('SELECT image_path AS p FROM product_images WHERE product_id=@id ORDER BY sort_order,id').all({ id }).map((r) => r.p)
function setPictures(id, names) {
  run(`DELETE FROM product_images WHERE product_id=${id}`)
  names.forEach((name, i) => run(`INSERT INTO product_images(product_id,image_path,sort_order) VALUES(${id},'${url(name)}',${i})`))
  run(`UPDATE products SET image_path='${url(names[0])}' WHERE id=${id}`)
}
let next = 0
function product() {
  const id = ++next
  seedStockFixture(raw, () => run(`INSERT INTO products(id,name,name_key,barcode,unit,description,category,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,discount_enabled,discount_type,discount_percent,discount_amount_usd,updated_at)
    VALUES(${id},'Tea ${id}','tea ${id}','80000${id}','pcs','Green','Drinks',9,12.5,50000,1,4000,0,'percent',0,0,'2026-12-27 09:00:00')`))
  return id
}
const open = (id) => ({ ...row(id), image_gallery: pictures(id) })
const gallery = (names) => ({ image_gallery: names.map(url), image_path: url(names[0]) })
const form = (opened, edits) => ({ ...opened, ...edits, seen: { ...opened } })
const restore = (before, after, keys) => ({ ...Object.fromEntries(keys.map((k) => [k, before[k]])), seen: Object.fromEntries(keys.map((k) => [k, after[k]])), restore: true, userId: 1 })

const reviewer = { id: 2, username: 'staff', name: 'Staff', permissions: JSON.stringify({ products: 'review', product_cost_view: true, product_cost_edit: true, 'products:price': 'review' }) }
const queue = async (id, edits) => {
  const before = open(id)
  h.setUser(reviewer)
  const queued = await put(id, form(before, edits))
  h.setUser(owner)
  assert.equal(queued.status, 202, JSON.stringify(queued.json))
  return queued.json.pendingActionId
}
const approve = (pending) => send(reviews, 'POST', `/${pending}/approve`, {})

const cases = {
  async pictures() {
    // B adds a picture while A's form is open; A adds another.
    let id = product(); setPictures(id, ['a'])
    let opened = open(id)
    assert.equal((await put(id, form(open(id), gallery(['a', 'b'])))).status, 200)
    let res = await put(id, form(opened, gallery(['a', 'c'])))
    assert.equal(res.status, 409, JSON.stringify(res.json))
    assert.deepEqual(res.json.changed, [{ field: 'image_gallery' }])
    assert.deepEqual(pictures(id), [url('a'), url('b')])
    // A's description alone leaves B's picture.
    res = await put(id, form(opened, { description: 'mine' }))
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.deepEqual(pictures(id), [url('a'), url('b')])
    // Undo of an added picture after another person added one.
    id = product(); setPictures(id, ['a'])
    opened = open(id)
    assert.equal((await put(id, form(opened, gallery(['a', 'c'])))).status, 200)
    const after = open(id)
    assert.equal((await put(id, form(open(id), gallery(['a', 'c', 'b'])))).status, 200)
    res = await put(id, restore(opened, after, ['image_gallery', 'image_path']))
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.ok(res.json.kept.some((change) => change.field === 'image_gallery'))
    assert.deepEqual(pictures(id), [url('a'), url('c'), url('b')])
    // A waiting picture edit is not approved over a picture added since.
    id = product(); setPictures(id, ['a'])
    const pending = await queue(id, gallery(['a', 'c']))
    assert.equal((await put(id, form(open(id), gallery(['a', 'b'])))).status, 200)
    res = await approve(pending)
    assert.equal(res.status, 409, JSON.stringify(res.json))
    assert.deepEqual(pictures(id), [url('a'), url('b')])
  },
  async groups() {
    // A types a percentage; B meanwhile gave an amount off. The discount is one thing.
    let id = product(), opened = open(id)
    otherPerson(id, "discount_enabled=1, discount_type='fixed', discount_amount_usd=2")
    let res = await put(id, form(opened, { discount_enabled: 1, discount_percent: 20 }))
    assert.equal(res.status, 409, JSON.stringify(res.json))
    assert.deepEqual([row(id).discount_type, row(id).discount_percent, row(id).discount_amount_usd], ['fixed', 0, 2])
    // Undo of 50 percent after B made it 20: nothing of the discount goes back.
    id = product(); opened = open(id)
    assert.equal((await put(id, form(opened, { discount_enabled: 1, discount_percent: 50 }))).status, 200)
    const after = open(id)
    otherPerson(id, 'discount_percent=20')
    res = await put(id, restore(opened, after, ['discount_enabled', 'discount_percent']))
    assert.deepEqual([row(id).discount_enabled, row(id).discount_percent], [1, 20], JSON.stringify(res.json))
    // Only the riel price was changed by somebody else: neither half is overwritten.
    id = product(); opened = open(id)
    otherPerson(id, 'selling_price_khr=58000')
    res = await put(id, form(opened, { selling_price_usd: 14, selling_price_khr: 50000 }))
    assert.equal(res.status, 409, JSON.stringify(res.json))
    assert.deepEqual([row(id).selling_price_usd, row(id).selling_price_khr], [12.5, 58000])
    id = product(); opened = open(id)
    assert.equal((await put(id, form(opened, { selling_price_usd: 14, selling_price_khr: 57400 }))).status, 200)
    const priced = open(id)
    otherPerson(id, 'selling_price_khr=58000')
    res = await put(id, restore(opened, priced, ['selling_price_usd', 'selling_price_khr']))
    assert.deepEqual([row(id).selling_price_usd, row(id).selling_price_khr], [14, 58000], JSON.stringify(res.json))
  },
  async waiting() {
    // A waiting edit compares only what it writes: a cost that a received date moved since does not block a category.
    let id = product()
    let pending = await queue(id, { category: 'Gift' })
    otherPerson(id, 'cost_price_usd=9, cost_price_khr=36000, selling_price_usd=15')
    let res = await approve(pending)
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.deepEqual([row(id).category, row(id).cost_price_usd, row(id).selling_price_usd], ['Gift', 9, 15])
    // What it does write is still refused after a change.
    id = product()
    pending = await queue(id, { cost_price_usd: 2 })
    otherPerson(id, 'cost_price_usd=9')
    seedStockFixture(raw, () => run(`INSERT INTO product_cost_entries(product_id,cost_usd,previous_cost_usd,source,created_at) VALUES(${id},9,1,'manual','2026-12-27 11:00:00')`))
    res = await approve(pending)
    assert.equal(res.status, 409, JSON.stringify(res.json))
    assert.equal(row(id).cost_price_usd, 9)
  },
  async formatting() {
    // The form states an empty wholesale price as 0, a price in whole cents and a cost in four places: none of these is a change.
    let id = product()
    seedStockFixture(raw, () => run(`UPDATE products SET wholesale_price_usd=NULL, selling_price_usd=1.777 WHERE id=${id}`))
    const opened = open(id)
    otherPerson(id, 'wholesale_price_usd=3, selling_price_usd=5')
    let res = await put(id, form(opened, { wholesale_price_usd: 0, selling_price_usd: 1.78, description: 'mine' }))
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.deepEqual([row(id).wholesale_price_usd, row(id).selling_price_usd, row(id).description], [3, 5, 'mine'])
    // A cost typed with more decimals than are stored is put back by Undo.
    id = product()
    const before = open(id)
    assert.equal((await put(id, form(before, { cost_price_usd: 1.234567 }))).status, 200)
    res = await put(id, restore(before, { ...open(id), cost_price_usd: 1.234567 }, ['cost_price_usd']))
    assert.equal(row(id).cost_price_usd, 1, JSON.stringify(res.json.kept))
  },
  async mergeFromForm() {
    // Another product's name and barcode typed in the form: the merge's highest price stays; only what was typed is written.
    for (const [withSeen, typed, expected] of [[true, {}, 12.5], [false, {}, 12.5], [true, { selling_price_usd: 6 }, 6]]) {
      const kept = product(), edited = product()
      seedStockFixture(raw, () => run(`UPDATE products SET stock_quantity=0 WHERE id IN (${kept},${edited})`))
      seedStockFixture(raw, () => run(`UPDATE products SET selling_price_usd=4.75, selling_price_khr=19000, description='Old' WHERE id=${edited}`))
      const opened = open(edited)
      const target = row(kept)
      const body = { ...opened, name: target.name, barcode: target.barcode, ...typed }
      const res = await put(edited, withSeen ? { ...body, seen: { ...opened } } : body)
      assert.equal(res.status, 200, JSON.stringify(res.json))
      assert.equal(res.json.merged_into, kept)
      assert.deepEqual([row(kept).selling_price_usd, row(kept).description], [expected, 'Green'], `seen ${withSeen} ${JSON.stringify(typed)}`)
    }
  },
  async mergeTypedPriceUndo() {
    // A price typed in the merging edit is part of the merge: one Undo takes both back, and Redo brings both.
    const kept = product(), edited = product()
    seedStockFixture(raw, () => run(`UPDATE products SET stock_quantity=0 WHERE id IN (${kept},${edited})`))
    const opened = open(edited), target = row(kept)
    const res = await put(edited, form(opened, { name: target.name, barcode: target.barcode, selling_price_usd: 6, selling_price_khr: 24000 }))
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.deepEqual([row(kept).selling_price_usd, row(edited).is_active], [6, 0])
    const history = raw.prepare('SELECT id FROM action_history ORDER BY id DESC LIMIT 1').get({})
    const actions = h.load('routes/actionHistory.ts').default
    const undo = await send(actions, 'POST', `/${history.id}/undo`, { require_applied: true, expected_generation: 0 })
    assert.equal(undo.status, 200, JSON.stringify(undo.json))
    // P-3: the returned product has its own name and barcode again, never the kept one's.
    assert.deepEqual([row(kept).selling_price_usd, row(edited).is_active], [12.5, 1])
    assert.deepEqual([row(edited).name, row(edited).name_key, row(edited).barcode], [opened.name, opened.name_key, opened.barcode])
    const redo = await send(actions, 'POST', `/${history.id}/redo`, { require_applied: true, expected_generation: 1 })
    assert.equal(redo.status, 200, JSON.stringify(redo.json))
    assert.deepEqual([row(kept).selling_price_usd, row(edited).is_active], [6, 0])
    const again = await send(actions, 'POST', `/${history.id}/undo`, { require_applied: true, expected_generation: 2 })
    assert.equal(again.status, 200, JSON.stringify(again.json))
    assert.deepEqual([row(edited).name, row(edited).barcode, row(edited).is_active], [opened.name, opened.barcode, 1])
  },
  async mergeDiscountWhole() {
    // P-4: one discount field typed in the merging edit brings the whole discount, so the till gives what the form showed.
    for (const keptHas of ['discount_enabled=0', "discount_enabled=1, discount_type='fixed', discount_amount_usd=2"]) {
      const kept = product(), edited = product()
      seedStockFixture(raw, () => run(`UPDATE products SET stock_quantity=0 WHERE id IN (${kept},${edited})`))
      seedStockFixture(raw, () => run(`UPDATE products SET discount_enabled=1, discount_percent=10 WHERE id=${edited}`))
      seedStockFixture(raw, () => run(`UPDATE products SET ${keptHas} WHERE id=${kept}`))
      const opened = open(edited), target = row(kept)
      const res = await put(edited, form(opened, { name: target.name, barcode: target.barcode, discount_percent: 20 }))
      assert.equal(res.status, 200, JSON.stringify(res.json))
      assert.deepEqual([row(kept).discount_enabled, row(kept).discount_type, row(kept).discount_percent, row(kept).discount_amount_usd], [1, 'percent', 20, 0], keptHas)
    }
  },
  async mergeApprovalLeftOut() {
    // L-7: what an approved merging edit left out never lists the request's own control keys.
    const kept = product(), edited = product()
    seedStockFixture(raw, () => run(`UPDATE products SET stock_quantity=0 WHERE id IN (${kept},${edited})`))
    const target = row(kept)
    const res = await approve(await queue(edited, { name: target.name, barcode: target.barcode, description: 'Black', userId: 2, userName: 'staff' }))
    assert.equal(res.json.code, 'review_merge_confirm_required', JSON.stringify(res.json))
    assert.deepEqual(res.json.preview.restUnapplied, ['description'])
  },
  async mergeKeptRenamedBetween() {
    // S-1: the kept product is renamed after it was found and before the merge reads it: nothing is merged into it.
    const kept = product(), edited = product()
    seedStockFixture(raw, () => run(`UPDATE products SET stock_quantity=0 WHERE id IN (${kept},${edited})`))
    const opened = open(edited), target = row(kept)
    raw.prepare(`CREATE TRIGGER other_person AFTER UPDATE OF name ON products WHEN NEW.id=${edited} BEGIN UPDATE products SET name='Silk', barcode='556' WHERE id=${kept}; END`).run({})
    const res = await put(edited, form(opened, { name: target.name, barcode: target.barcode }))
    raw.prepare('DROP TRIGGER other_person').run({})
    assert.notEqual(res.status, 200, JSON.stringify(res.json))
    assert.equal(row(edited).is_active, 1)
  },
  async mergeApprovalUndo() {
    // S-3: the Undo of a merge approved in the Review Queue gives the edited product its name and barcode back.
    const kept = product(), edited = product()
    seedStockFixture(raw, () => run(`UPDATE products SET stock_quantity=0 WHERE id IN (${kept},${edited})`))
    const opened = open(edited), target = row(kept)
    const rights = reviewer.permissions
    reviewer.permissions = JSON.stringify({ ...JSON.parse(rights), 'products:merge_duplicates': 'review' })
    seedStockFixture(raw, () => run(`INSERT OR REPLACE INTO users(id,username,name,password,is_active,permissions) VALUES(2,'staff','Staff','x',1,'${reviewer.permissions}')`))
    const pending = await queue(edited, { name: target.name, barcode: target.barcode })
    reviewer.permissions = rights
    const asked = await approve(pending)
    assert.equal(asked.json.code, 'review_merge_confirm_required', JSON.stringify(asked.json))
    const res = await send(reviews, 'POST', `/${pending}/approve`, { confirm_merge_into: asked.json.preview.survivorId, confirm_fingerprint: asked.json.preview.fingerprint })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    const history = raw.prepare('SELECT id FROM action_history ORDER BY id DESC LIMIT 1').get({})
    const undo = await send(h.load('routes/actionHistory.ts').default, 'POST', `/${history.id}/undo`, { require_applied: true, expected_generation: 0 })
    assert.equal(undo.status, 200, JSON.stringify(undo.json))
    assert.deepEqual([row(edited).name, row(edited).barcode, row(edited).is_active], [opened.name, opened.barcode, 1])
  },
  async mergeUndoBarcodeTaken() {
    // Another product took the old barcode since: the Undo is refused, never two products with one barcode.
    const kept = product(), edited = product(), later = product()
    seedStockFixture(raw, () => run(`UPDATE products SET stock_quantity=0 WHERE id IN (${kept},${edited})`))
    const opened = open(edited), target = row(kept)
    const res = await put(edited, form(opened, { name: target.name, barcode: target.barcode }))
    assert.equal(res.status, 200, JSON.stringify(res.json))
    seedStockFixture(raw, () => run(`UPDATE products SET barcode='${opened.barcode}' WHERE id=${later}`))
    const history = raw.prepare('SELECT id FROM action_history ORDER BY id DESC LIMIT 1').get({})
    const undo = await send(h.load('routes/actionHistory.ts').default, 'POST', `/${history.id}/undo`, { require_applied: true, expected_generation: 0 })
    assert.equal(undo.status, 409, JSON.stringify(undo.json))
    assert.match(JSON.stringify(undo.json), /barcode/)
    assert.equal(row(edited).is_active, 0)
  },
  async renameUndo() {
    // The old name now belongs to another product: Undo keeps the new name and merges nothing.
    const id = product(), other = product()
    const before = open(id)
    assert.equal((await put(id, form(before, { name: 'Balm X', barcode: '999999', description: 'Black' }))).status, 200)
    const after = open(id)
    seedStockFixture(raw, () => run(`UPDATE products SET name='${before.name}', name_key='${before.name.toLowerCase()}', barcode='${before.barcode}' WHERE id=${other}`))
    const res = await put(id, restore(before, after, ['name', 'barcode', 'description']))
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.deepEqual([row(id).name, row(id).barcode, row(id).description, row(id).is_active, row(other).is_active], ['Balm X', '999999', 'Green', 1, 1])
    assert.deepEqual(res.json.kept.map((change) => change.field), ['name', 'barcode'])
  },
  async olderEmptyUndo() {
    // An older page takes any 200 as done: an Undo that changes nothing says so with a refusal.
    const id = product()
    const res = await put(id, { name: row(id).name, category: 'Other', is_group: 0, parent_id: null, userId: 1 })
    assert.equal(res.status, 409, JSON.stringify(res.json))
    assert.match(res.json.error, /Nothing was undone/)
    assert.equal(row(id).category, 'Drinks')
  },
}

;(async () => {
  let failed = 0
  for (const [name, test] of Object.entries(cases)) {
    if (process.argv[2] && process.argv[2] !== name) continue
    try { await test(); console.log('ok', name) } catch (error) { failed++; console.log('not ok', name, String(error.message).slice(0, 400)) }
  }
  if (failed) process.exit(1)
  console.log('PASS product edit overwrites')
})()
