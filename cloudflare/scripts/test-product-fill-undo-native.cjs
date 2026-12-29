'use strict'
// Undo of the missing details and category names through the whole Worker (the real products and action history routes, every
// migration, in-memory database). Every name is invented.
const assert = require('node:assert/strict')
const { createExactShop } = require('./harness/exact-shop.cjs')
const { ADMIN_PASSWORD } = require('./harness/exact-world.cjs')
const { makeFakeR2 } = require('./harness/fake_r2.cjs')

let failed = 0
async function check(world, name, fn) {
  try { await world.run(fn); console.log('PASS ' + name) } catch (error) { failed++; console.error('FAIL ' + name, error.stack || error.message) }
}

;(async () => {
  const shop = await createExactShop(), w = shop.world
  let next = 5000
  const add = (name, { category = 'Gels', categories = category, unit = 'pcs' } = {}) => {
    const id = ++next
    w.stockWrite(() => w.raw.prepare(`INSERT INTO products(id,name,brand,brands,brand_compact,category,categories,unit,unit_normalized,barcode,is_active,stock_quantity,selling_price_usd,updated_at)
      VALUES(?,?,'Velta','Velta','velta',?,?,?,?,?,1,0,1,'2026-12-01T00:00:00.000Z')`).run(id, name, category, categories, unit, unit, `99${id}`))
    return id
  }
  const read = (id) => w.row('SELECT name, category, categories, unit, updated_at FROM products WHERE id = ?', id)
  const ok = (answer) => { assert.equal(answer.status, 200, answer.text.slice(0, 300)); return answer.json }
  const fill = async (items, step) => ok(await shop.call('POST', '/api/products/data-gaps/fill', { items, ...(step ? { step_id: step } : {}) }))
  const rename = (ids, from, to) => ids.map((id) => ({ id, category: to, from }))
  const replay = (id, direction = 'undo') => shop.call('POST', `/api/action-history/${id}/${direction}`, { require_applied: true })
  const status = (id) => w.row('SELECT status FROM action_history WHERE id = ?', id).status

  await check(w, 'Undo puts back what still holds the new value and names the products changed meanwhile', async () => {
    const blank = add('Eye gel', { categories: null }), plain = add('Hand gel'), edited = add('Hair gel'), gone = add('Foot gel')
    const step = (await fill(rename([blank, plain, edited, gone], 'Gels', 'Skin - Gels'))).action_history_id
    // The product editor writes the second list out when only the description is typed.
    ok(await shop.call('PUT', `/api/products/${blank}`, { name: 'Eye gel', category: 'Skin - Gels', categories: 'Skin - Gels', description: 'typed later', expectedUpdatedAt: read(blank).updated_at }))
    assert.equal(read(blank).categories, 'Skin - Gels')
    w.exec(`UPDATE products SET category = 'Gifts', categories = 'Gifts' WHERE id = ${edited}`)
    w.exec(`UPDATE products SET categories = '' WHERE id = ${gone}`)
    const answer = ok(await replay(step))
    assert.deepEqual(answer.kept, ['Hair gel'])
    assert.deepEqual([blank, plain, edited, gone].map((id) => read(id).category), ['Gels', 'Gels', 'Gifts', 'Gels'])
    assert.equal(read(blank).categories, null)
    assert.equal(status(step), 'redoable')
    const redone = ok(await replay(step, 'redo'))
    assert.deepEqual(redone.kept, ['Hair gel'])
    assert.deepEqual([blank, plain, edited, gone].map((id) => read(id).category), ['Skin - Gels', 'Skin - Gels', 'Gifts', 'Skin - Gels'])
  })

  await check(w, 'an empty field filled, then emptied by hand, is not reported as changed', async () => {
    const id = add('Bare gel', { unit: null })
    const step = (await fill([{ id, unit: 'tube', updated_at: read(id).updated_at }])).action_history_id
    w.exec(`UPDATE products SET unit = '' WHERE id = ${id}`)
    const answer = ok(await replay(step))
    assert.equal(answer.kept, undefined)
    assert.equal(status(step), 'redoable')
  })

  await check(w, 'a long step is cut into records of about 250 products, and each is put back by itself', async () => {
    const ids = []
    for (let i = 0; i < 700; i++) ids.push(add(`Gel ${i}`))
    const records = []
    let step = 0
    for (let at = 0; at < ids.length; at += 50) {
      step = (await fill(rename(ids.slice(at, at + 50), 'Gels', 'Skin - Gels'), step)).action_history_id
      if (!records.includes(step)) records.push(step)
    }
    const rows = records.map((id) => w.row(`SELECT length(CAST(undo_payload AS BLOB)) AS bytes, json_array_length(undo_payload, '$.rows') AS n FROM action_history WHERE id = ?`, id))
    assert.ok(records.length >= 3, `records ${records.length}`)
    assert.ok(rows.every((row) => row.bytes <= 41000 && row.n <= 300), JSON.stringify(rows))
    ok(await replay(records.at(-1)))
    assert.equal(w.row("SELECT COUNT(*) AS n FROM products WHERE category = 'Skin - Gels'").n, 700 - rows.at(-1).n)
    for (const id of records.slice(0, -1).reverse()) ok(await replay(id))
    assert.equal(w.row("SELECT COUNT(*) AS n FROM products WHERE category = 'Skin - Gels'").n, 0)
  })

  await check(w, 'the products and the record turn in one batch: a Worker stopped right after it leaves them together', async () => {
    const id = add('Stop gel')
    const step = (await fill(rename([id], 'Gels', 'Skin - Gels'))).action_history_id
    const env = w.live().env, prepare = env.DB.prepare
    let stopped = 0
    env.DB.prepare = function (sql) {
      if (/UPDATE action_history SET status = [^,]+, last_error = NULL/.test(sql)){ stopped += 1; throw new Error('the Worker was stopped') }
      return prepare.call(this, sql)
    }
    const answer = await replay(step)
    env.DB.prepare = prepare
    assert.ok(stopped > 0 && answer.status >= 500, `${stopped} ${answer.status}`)
    assert.equal(read(id).category, 'Gels')
    assert.equal(status(step), 'redoable')
  })

  await check(w, 'products already back with the record still undoable: Undo finishes it', async () => {
    const id = add('Half gel')
    const step = (await fill(rename([id], 'Gels', 'Skin - Gels'))).action_history_id
    w.exec(`UPDATE products SET category = 'Gels', categories = 'Gels' WHERE id = ${id}`)
    const answer = ok(await replay(step))
    assert.equal(answer.kept, undefined)
    assert.equal(status(step), 'redoable')
  })

  await check(w, 'a barcode typed with Khmer digits is stored in plain digits, and only zeros in either are refused', async () => {
    const id = add('Khmer gel')
    w.exec(`UPDATE products SET barcode = NULL WHERE id = ${id}`)
    const at = read(id).updated_at
    for (const zeros of ['០០០', '0០0']) {
      assert.equal((await shop.call('POST', '/api/products/data-gaps/fill', { items: [{ id, barcode: zeros, updated_at: at }] })).status, 400, zeros)
    }
    assert.equal((await fill([{ id, barcode: ' ៨៨៥០១២៣ ', updated_at: at }])).filled, 1)
    assert.equal(w.row('SELECT barcode FROM products WHERE id = ?', id).barcode, '8850123')
  })

  await check(w, 'the history list and the replay answer leave the rows of a step record out', async () => {
    const id = add('List gel')
    const step = (await fill(rename([id], 'Gels', 'Skin - Gels'))).action_history_id
    const listed = ok(await shop.call('GET', '/api/action-history?scope=products')).items.find((item) => item.id === step)
    assert.equal(listed.undo_payload.applier, 'product.fill_details')
    assert.ok(!('rows' in listed.undo_payload) && !('rows' in listed.redo_payload), JSON.stringify(listed.undo_payload))
    assert.equal(listed.server_replayable, true)
    const answer = ok(await replay(step))
    assert.ok(!('rows' in answer.payload) && !('rows' in answer.item.undo_payload), JSON.stringify(answer.payload))
    assert.equal(read(id).category, 'Gels')
  })

  await check(w, 'a batch that joins the record while it is being undone stops the Undo, and pressing again takes both', async () => {
    const first = add('Race gel'), second = add('Race gel two')
    const step = (await fill(rename([first], 'Gels', 'Skin - Gels'))).action_history_id
    const env = w.live().env, batch = env.DB.batch
    env.DB.batch = async function (statements) {
      if (!statements.some((statement) => /UPDATE products SET/.test(statement.sql))) return batch.call(this, statements)
      env.DB.batch = batch
      assert.equal((await fill(rename([second], 'Gels', 'Skin - Gels'), step)).action_history_id, step)
      return batch.call(this, statements)
    }
    const answer = await replay(step)
    env.DB.batch = batch
    assert.deepEqual([answer.status, answer.json.code], [409, 'undo_record_grew'], answer.text.slice(0, 200))
    assert.deepEqual([read(first).category, status(step)], ['Skin - Gels', 'undoable'])
    ok(await replay(step))
    assert.deepEqual([read(first).category, read(second).category], ['Gels', 'Gels'])
  })

  const file = 'private/product-proposals.json'
  const bucket = () => w.live().env.ASSETS
  const loadFile = async (id) => {
    w.live().env.ASSETS = makeFakeR2()
    ok(await shop.call('POST', '/api/products/data-gaps/proposals', [{ id, brand: 'Velta' }]))
    assert.ok(bucket()._store.has(file))
  }
  const audits = (action) => w.row('SELECT COUNT(*) AS n FROM audit_logs WHERE action = ?', action).n

  await check(w, 'loading and removing a proposals file write one audit row each', async () => {
    await loadFile(add('File gel'))
    assert.equal(audits('load_product_proposals'), 1)
    ok(await shop.call('DELETE', '/api/products/data-gaps/proposals'))
    assert.equal(audits('remove_product_proposals'), 1)
  })

  for (const [name, url, body, stays] of [
    ['a factory reset', '/api/system/factory-reset', { confirm: 'FACTORY RESET' }, false],
    ['a full data reset', '/api/system/reset-data', { mode: 'all', confirm: 'DELETE ALL DATA' }, false],
    ['a products reset', '/api/system/reset-data', { mode: 'products', confirm: 'RESET PRODUCTS' }, false],
    ['a sales reset (the products stay)', '/api/system/reset-data', { mode: 'sales', confirm: 'RESET SALES' }, true],
  ]) {
    await check(w, `${name} ${stays ? 'keeps' : 'removes'} the proposals file`, async () => {
      await loadFile(add('Reset gel'))
      ok(await shop.call('POST', url, { ...body, acknowledged: true, currentPassword: ADMIN_PASSWORD }))
      assert.equal(bucket()._store.has(file), stays)
    })
  }

  const listRows = () => w.rows('SELECT id, name, color FROM categories ORDER BY name').map((row) => ({ ...row }))
  const listNames = () => listRows().map((row) => row.name)
  const listed = (name, color = '#112233') => w.raw.prepare('INSERT INTO categories(name, color) VALUES (?, ?)').run(name, color)
  const move = async (ids, step) => fill(rename(ids, 'Gels', 'Skin - Gels'), step)

  await check(w, 'a whole move drops the old name from the category list and adds the new one; Undo and Redo turn both', async () => {
    listed('Gels')
    const before = listRows(), one = add('List one'), two = add('List two')
    const step = (await move([one])).action_history_id
    assert.deepEqual(listNames(), ['Gels', 'Skin - Gels'], 'a name that still has a product stays')
    assert.equal((await move([two], step)).action_history_id, step)
    assert.deepEqual(listNames(), ['Skin - Gels'])
    ok(await replay(step))
    assert.deepEqual(listRows(), before, 'the old row is back once, with its number and colour, and the new one is gone')
    ok(await replay(step, 'redo'))
    assert.deepEqual(listNames(), ['Skin - Gels'])
  })

  await check(w, 'a removed or inactive product, or a second category, keeps the old name in the list', async () => {
    listed('Gels')
    const off = add('Off gel'), moved = add('On gel')
    w.stockWrite(() => w.exec(`UPDATE products SET is_active = 0 WHERE id = ${off}`))
    await move([moved])
    assert.deepEqual(listNames(), ['Gels', 'Skin - Gels'])
    w.stockWrite(() => w.exec(`UPDATE products SET category = 'Other', categories = 'Other||gels' WHERE id = ${off}`))
    const again = add('On gel two')
    await move([again])
    assert.deepEqual(listNames(), ['Gels', 'Skin - Gels'])
  })

  await check(w, 'a step in two records: whichever is undone first brings the old row back, and only once', async () => {
    listed('Gels')
    const before = listRows(), one = add('Long one'), two = add('Long two')
    const first = (await move([one])).action_history_id
    w.raw.prepare(`UPDATE action_history SET undo_payload = json_set(undo_payload, '$.pad', ?) WHERE id = ?`).run('x'.repeat(41000), first)
    const second = (await move([two], first)).action_history_id
    assert.notEqual(second, first)
    ok(await replay(first))
    assert.deepEqual(listNames(), ['Gels', 'Skin - Gels'], 'the new name is still used')
    ok(await replay(second))
    assert.deepEqual(listRows(), before)
  })

  await check(w, 'Undo leaves a row somebody made meanwhile, and a new name that another product uses', async () => {
    listed('Gels')
    const id = add('Mine gel')
    const step = (await move([id])).action_history_id
    listed('gels', '#ff0000')
    add('Uses the new name', { category: 'Skin - Gels' })
    ok(await replay(step))
    assert.deepEqual(listRows().map((row) => [row.name, row.color]), [['Skin - Gels', '#6366f1'], ['gels', '#ff0000']])
  })

  const moveAs = (ids, from, step) => fill(rename(ids, from, `Skin - ${from}`), step)

  await check(w, 'several old names in one record all come back, and so does a name whose products lie in two records', async () => {
    listed('Gels', '#111111'); listed('Balms', '#222222'); listed('Soaps', '#333333')
    const before = listRows()
    const gel = add('Three gel'), balm = add('Three balm', { category: 'Balms' }), soap = add('Three soap', { category: 'Soaps' }), late = add('Late gel')
    const first = (await moveAs([gel], 'Gels')).action_history_id
    assert.equal((await moveAs([balm], 'Balms', first)).action_history_id, first)
    assert.equal((await moveAs([soap], 'Soaps', first)).action_history_id, first)
    w.raw.prepare(`UPDATE action_history SET undo_payload = json_set(undo_payload, '$.pad', ?) WHERE id = ?`).run('x'.repeat(41000), first)
    const second = (await moveAs([late], 'Gels', first)).action_history_id
    assert.notEqual(second, first)
    ok(await replay(second))
    ok(await replay(first))
    assert.deepEqual(listRows(), before)
  })

  await check(w, 'the check that no product holds an old name asks the category index first', async () => {
    listed('Gels')
    const id = add('Plan gel'), env = w.live().env, batch = env.DB.batch
    let sql = ''
    env.DB.batch = function (statements) {
      sql ||= statements.map((statement) => statement.sql).find((text) => /DELETE FROM categories/.test(text)) || ''
      return batch.call(this, statements)
    }
    await move([id])
    env.DB.batch = batch
    const probe = () => w.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(JSON.stringify(['Gels'])).map((row) => row.detail)
    const asks = (plan) => assert.ok(plan.some((detail) => /SEARCH p USING (COVERING )?INDEX idx_products_category_lower_pg/.test(detail)), plan.join(' | '))
    asks(probe())
    w.raw.exec('ANALYZE')
    asks(probe())
  })

  await check(w, 'two administrators at once, and the same press twice, leave one new row and no old one', async () => {
    listed('Gels')
    const ids = [add('Twice one'), add('Twice two')]
    const [a, b] = await Promise.all([move(ids), move(ids)])
    assert.equal(a.filled + b.filled, 2)
    assert.equal((await move(ids)).filled, 0)
    assert.deepEqual(listNames(), ['Skin - Gels'])
  })

  await check(w, 'the read keeps naming a promotion on a dropped name and says which old names stay', async () => {
    w.live().env.ASSETS = makeFakeR2()
    listed('Gels')
    w.exec(`INSERT INTO promotion_rules(title,rule_type,percent_off,scope_type,category,product_ids,is_active) VALUES('Gel week','percent_off',10,'category','Gels','[]',1)`)
    const off = add('Off promo gel'), on = add('On promo gel'), solo = add('Solo wash', { category: 'Wash' })
    w.stockWrite(() => w.exec(`UPDATE products SET is_active = 0 WHERE id = ${off}`))
    ok(await shop.call('POST', '/api/products/data-gaps/proposals', [[on, 'Gels', 'Skin - Gels', 'sure', ''], [solo, 'Wash', 'Body - Wash', 'sure', '']]))
    const read1 = ok(await shop.call('GET', '/api/products/data-gaps/missing'))
    assert.deepEqual(read1.held_names, ['Gels'])
    await move([on])
    assert.deepEqual(ok(await shop.call('GET', '/api/products/data-gaps/missing')).promotions, [{ title: 'Gel week', field: 'category', name: 'Gels' }])
  })

  if (failed) process.exit(1)
  process.exit(0)
})()
