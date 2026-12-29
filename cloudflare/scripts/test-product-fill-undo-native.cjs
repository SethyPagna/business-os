'use strict'
// Undo of the missing details and category names through the whole Worker (the real products and action history routes, every
// migration, in-memory database). Every name is invented.
const assert = require('node:assert/strict')
const { createExactShop } = require('./harness/exact-shop.cjs')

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

  if (failed) process.exit(1)
  process.exit(0)
})()
