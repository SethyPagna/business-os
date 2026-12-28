'use strict'
// POST /api/suppliers/attribute-lots: one place to set a missing supplier on received dates of several products (6.0.3913).
// REAL routes/contacts.ts and routes/actionHistory.ts over the full migration chain: all or nothing, exact Undo, Redo, rights.
//
// Run (from cloudflare/): node scripts/test-supplier-attribute-lots-native.cjs
const assert = require('node:assert/strict')
const { createFeesWorld } = require('./harness/fees_world.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

let passed = 0
let failed = 0
async function check(name, run) {
  try { await run(); passed += 1; console.log(`PASS ${name}`) }
  catch (error) { failed += 1; console.log(`FAIL ${name}\n${error.stack || error}`) }
}

function world() {
  let user = null
  const sent = { broadcasts: [], bumps: [] }
  const bump = async (env, names) => { sent.bumps.push(...[].concat(names)) }
  const w = createFeesWorld({
    overrides: {
      '../lib/auth': { requireAuth: async (c, next) => { if (!user) return c.json({ error: 'Not authenticated' }, 401); c.set('user', user); return next() } },
      '../lib/cache': { bumpVersion: bump, bumpVersions: bump, getVersionWithFallback: async () => '1', getVersionsWithFallback: async (env, names) => names.map(() => '1'), cacheIdentity: () => ({ scope: 'neutral' }) },
      '../durable-objects/broadcastHub': { broadcast: async (env, channel) => { sent.broadcasts.push(channel) } },
      '../lib/phoneCache': { cachedPhoneJson: async (request, ctx, who, version, ttl, producer) => producer() },
    },
  })
  const { Hono } = require('hono')
  const app = new Hono()
  app.route('/api/action-history', w.load('routes/actionHistory.ts').default)
  app.route('/api', w.load('routes/contacts.ts').default)
  async function call(method, url, body, as) {
    user = as
    const waits = []
    const init = { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }
    const response = await app.request(url, init, {}, { waitUntil: (p) => waits.push(p), passThroughOnException() {} })
    await Promise.allSettled(waits)
    const text = await response.text()
    let json = null
    try { json = JSON.parse(text) } catch { json = text }
    return { status: response.status, json }
  }
  const sql = w.sql
  const person = (id, permissions) => {
    const u = { id, username: `p${id}`, name: `P ${id}`, role_code: 'staff', is_active: 1, permissions: JSON.stringify(permissions), role_permissions: null }
    sql.prepare('INSERT OR REPLACE INTO users (id, username, name, password, permissions, is_active) VALUES (?, ?, ?, ?, ?, 1)').run(u.id, u.username, u.name, 'x', u.permissions)
    return u
  }
  const full = { contacts: true, contacts_suppliers: true, products: true, product_supplier_view: true }
  const users = {
    full: person(20, full),
    noSupplierSection: person(21, { ...full, contacts_suppliers: false }),
    noEdit: person(22, { ...full, 'products:edit': false }),
    reviewProducts: person(23, { ...full, products: 'review' }),
    noView: person(24, { ...full, product_supplier_view: false }),
    noSwitch: person(25, { ...full, 'products:supplier': false }),
    noContacts: person(26, { ...full, contacts: false }),
  }
  sql.exec('DELETE FROM product_batches')
  sql.exec('DELETE FROM suppliers')
  sql.exec("INSERT INTO branches (id, name, role, is_active) VALUES (1, 'Store', 'shop', 1)")
  sql.exec("INSERT INTO suppliers (id, name) VALUES (1, 'Acme'), (2, 'Beta')")
  seedStockFixture(sql, () => {
    for (const id of [1, 2, 3]) sql.prepare('INSERT INTO products (id, name, is_active, stock_quantity) VALUES (?, ?, 1, 5)').run(id, `Product ${id}`)
    const lot = sql.prepare(`INSERT INTO product_batches (id, variant_product_id, batch_key, received_at, supplier_id, supplier_name, received_branch_id, received_quantity, unit_cost_usd, received_cost_usd, payment_status, is_active)
      VALUES (?, ?, ?, '2026-10-01', ?, ?, 1, 5, 2, ?, 'credit', ?)`)
    lot.run(11, 1, 'a', null, null, 10, 1)
    lot.run(12, 2, 'b', null, 'Gamma', 20, 1)
    lot.run(13, 3, 'c', 99, 'Gone Co', 30, 1)
    lot.run(14, 1, 'd', 2, 'Beta', 40, 1)
    lot.run(15, 2, 'e', null, null, 50, 0)
    for (const id of [11, 12, 13, 14]) sql.prepare('INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (?, 1, 5)').run(id)
  })
  return { w, sql, call, users, sent }
}

const lots = (sql) => sql.prepare('SELECT id, supplier_id, supplier_name FROM product_batches ORDER BY id').all().map((r) => [r.id, r.supplier_id, r.supplier_name])
// everything that is stock or money, which this action must never change
const figures = (sql) => JSON.stringify([
  sql.prepare('SELECT id, received_quantity, unit_cost_usd, received_cost_usd, payment_status, received_branch_id, received_at, is_active FROM product_batches ORDER BY id').all(),
  sql.prepare('SELECT batch_id, branch_id, quantity FROM branch_batch_stock ORDER BY batch_id').all(),
  sql.prepare('SELECT id, stock_quantity, cost_price_usd, supplier FROM products ORDER BY id').all(),
  sql.prepare('SELECT COUNT(*) AS n FROM inventory_movements').all(),
])
const records = (sql) => [
  sql.prepare("SELECT COUNT(*) AS n FROM undo_snapshots WHERE kind = 'supplier.backfill'").get().n,
  sql.prepare('SELECT COUNT(*) AS n FROM action_history').get().n,
  sql.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'supplier_backfill'").get().n,
]
const attribute = (t, ids, as = t.users.full, supplier = 1) => t.call('POST', '/api/suppliers/attribute-lots', { supplier_id: supplier, batch_ids: ids }, as)
// read as the administrator: purchase cost is hidden from a person without the cost right
const report = async (t) => (await t.call('GET', '/api/suppliers/reports/stock-in-invoices?page_size=50', undefined, t.w.users.admin)).json

;(async () => {
  await check('several products at once: every lot gets the supplier, one history row, stock and money unchanged, the groups move', async () => {
    const t = world()
    const before = figures(t.sql)
    const start = await report(t)
    assert.deepEqual(start.invoices.map((row) => row.supplier_key).sort(), ['id:2', 'name:gamma', 'name:gone co', 'none'])
    const r = await attribute(t, [11, 12, 13, 12])
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.deepEqual([r.json.success, r.json.updated, r.json.supplier_name], [true, 3, 'Acme'])
    assert.ok(r.json.action_history_id > 0)
    assert.deepEqual(lots(t.sql).slice(0, 3), [[11, 1, 'Acme'], [12, 1, 'Acme'], [13, 1, 'Acme']])
    assert.equal(figures(t.sql), before)
    assert.deepEqual(records(t.sql), [1, 1, 1])
    const end = await report(t)
    assert.deepEqual(end.invoices.map((row) => [row.supplier_key, row.line_count, row.cost_usd]).sort(), [['id:1', 3, 60], ['id:2', 1, 40], ['none', 1, 50]],
      'the three active lots left the group none; the report still lists the inactive lot 15 there, and this route takes active lots only')
    assert.equal(end.totals.cost_usd, start.totals.cost_usd)
    assert.ok(t.sent.bumps.includes('products'))
    assert.deepEqual(t.sent.broadcasts.sort(), ['inventory', 'products'])
    const history = t.sql.prepare('SELECT * FROM action_history WHERE id = ?').get(r.json.action_history_id)
    assert.deepEqual([history.scope, history.entity, history.entity_id, history.status, history.reversible, history.created_by_id], ['global', 'product', null, 'undoable', 1, 20])
    const listed = (await t.call('GET', '/api/action-history?scope=global', undefined, t.users.full)).json
    const item = listed.items.find((row) => row.id === r.json.action_history_id)
    assert.equal(item?.server_replayable, true, 'the person sees it with a working Undo')
    const snapshot = JSON.parse(t.sql.prepare("SELECT payload_json FROM undo_snapshots WHERE kind = 'supplier.backfill'").get().payload_json)
    assert.deepEqual(Object.keys(snapshot).sort(), ['lots', 'productId', 'productIds', 'supplierId', 'supplierName'])
    assert.deepEqual([snapshot.productId, snapshot.productIds], [null, [1, 2, 3]], 'no single product stands for several')
    assert.deepEqual(snapshot.lots.find((lot) => lot.id === 13), { id: 13, prevSupplierId: 99, prevSupplierName: 'Gone Co' })
  })

  await check('Undo puts back exactly what was there (name without a record, dead id), Redo sets it again', async () => {
    const t = world()
    const original = lots(t.sql)
    const before = figures(t.sql)
    const r = await attribute(t, [11, 12, 13])
    assert.equal(r.status, 200, JSON.stringify(r.json))
    const undo = await t.call('POST', `/api/action-history/${r.json.action_history_id}/undo`, { require_applied: true }, t.users.full)
    assert.equal(undo.status, 200, JSON.stringify(undo.json))
    assert.deepEqual(lots(t.sql), original)
    const redo = await t.call('POST', `/api/action-history/${r.json.action_history_id}/redo`, { require_applied: true }, t.users.full)
    assert.equal(redo.status, 200, JSON.stringify(redo.json))
    assert.deepEqual(lots(t.sql).slice(0, 3), [[11, 1, 'Acme'], [12, 1, 'Acme'], [13, 1, 'Acme']])
    assert.equal(figures(t.sql), before)
  })

  await check('one product: the history and audit rows point at it', async () => {
    const t = world()
    const r = await attribute(t, [11])
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(t.sql.prepare('SELECT entity_id FROM action_history WHERE id = ?').get(r.json.action_history_id).entity_id, '1')
    const audit = t.sql.prepare("SELECT entity, entity_id FROM audit_logs WHERE action = 'supplier_backfill'").get()
    assert.deepEqual([audit.entity, String(audit.entity_id)], ['product', '1'])
  })

  await check('the lines of an opened invoice say which dates are active, so the page sends only those', async () => {
    const t = world()
    const opened = (await t.call('GET', '/api/suppliers/reports/stock-in-invoice-lines?supplier_key=none&day=2026-10-01', undefined, t.w.users.admin)).json
    assert.deepEqual(opened.lines.map((line) => [line.id, line.is_active]), [[11, 1], [15, 0]])
    const r = await attribute(t, opened.lines.filter((line) => line.is_active).map((line) => line.id))
    assert.deepEqual([r.status, r.json.updated], [200, 1])
  })

  await check('any id that is already set, inactive or unknown refuses everything', async () => {
    const t = world()
    const original = lots(t.sql)
    for (const [ids, code] of [[[11, 14], 'supplier_already_set'], [[14], 'supplier_already_set'], [[11, 15], 'received_date_gone'], [[11, 999], 'received_date_gone'], [[14, 15], 'received_date_gone']]) {
      const r = await attribute(t, ids)
      assert.equal(r.status, 409, `${ids}: ${JSON.stringify(r.json)}`)
      assert.equal(r.json.code, code, String(ids))
      assert.ok(r.json.error.length > 0)
    }
    assert.deepEqual(lots(t.sql), original)
    assert.deepEqual(records(t.sql), [0, 0, 0])
  })

  await check('a date with only a name counts for the supplier of that name, so nobody else can take it', async () => {
    const t = world()
    t.sql.exec("UPDATE product_batches SET supplier_name = '  bETA ' WHERE id = 12")
    const start = await report(t)
    assert.deepEqual(start.invoices.map((row) => row.supplier_key).sort(), ['id:2', 'name:gone co', 'none'], 'control: the report counts it for Beta')
    const original = lots(t.sql)
    const refused = await attribute(t, [11, 12])
    assert.deepEqual([refused.status, refused.json.code], [409, 'supplier_already_set'])
    assert.deepEqual(lots(t.sql), original)
    assert.deepEqual(records(t.sql), [0, 0, 0])
    assert.equal((await attribute(t, [12], t.users.full, 2)).status, 200, 'Beta itself may be linked')
    assert.deepEqual((await report(t)).totals, start.totals)
  })

  await check('the same save again after a lost answer is a success that writes nothing', async () => {
    const t = world()
    assert.equal((await attribute(t, [11, 12])).json.updated, 2)
    const after = [lots(t.sql), records(t.sql)]
    const again = await attribute(t, [12, 11])
    assert.deepEqual([again.status, again.json.success, again.json.updated, again.json.already], [200, true, 0, true], JSON.stringify(again.json))
    assert.deepEqual([lots(t.sql), records(t.sql)], after)
    assert.equal((await attribute(t, [11, 12], t.users.full, 2)).json.code, 'supplier_already_set', 'another supplier is no repeat')
    assert.equal((await attribute(t, [11, 12], t.users.noSwitch)).status, 403, 'a repeat asks the same rights')
  })

  await check('the supplier is removed between the read and the write: nothing is written', async () => {
    const t = world()
    const original = lots(t.sql)
    const batch = t.w.raw.batch.bind(t.w.raw)
    t.w.raw.batch = async (items) => { t.sql.exec('DELETE FROM suppliers WHERE id = 1'); return batch(items) }
    assert.equal((await attribute(t, [11])).status, 404)
    assert.deepEqual(lots(t.sql), original)
    assert.deepEqual(records(t.sql), [0, 0, 0])
  })

  await check('the answer of the write is lost and the database helper repeats it: saved once, and the answer says saved', async () => {
    const t = world()
    const batch = t.w.raw.batch.bind(t.w.raw)
    t.w.raw.batch = async (items) => { await batch(items); return batch(items) }
    const r = await attribute(t, [11, 12])
    assert.deepEqual([r.status, r.json.success, r.json.updated], [200, true, 2], JSON.stringify(r.json))
    assert.deepEqual(lots(t.sql).slice(0, 2), [[11, 1, 'Acme'], [12, 1, 'Acme']])
    assert.deepEqual(records(t.sql), [1, 1, 1], 'one Undo, one history line, one audit row')
    assert.deepEqual([t.sent.bumps.includes('products'), t.sent.broadcasts.length], [true, 2], 'the other screens hear of it')
  })

  await check('a change between the read and the write aborts the whole batch', async () => {
    const t = world()
    const batch = t.w.raw.batch.bind(t.w.raw)
    t.w.raw.batch = async (items) => {
      t.sql.exec("UPDATE product_batches SET supplier_id = 2, supplier_name = 'Beta' WHERE id = 12")
      return batch(items)
    }
    const r = await attribute(t, [11, 12])
    assert.equal(r.status, 409, JSON.stringify(r.json))
    assert.equal(r.json.code, 'supplier_already_set')
    assert.deepEqual(lots(t.sql).slice(0, 2), [[11, null, null], [12, 2, 'Beta']])
    assert.deepEqual(records(t.sql), [0, 0, 0])
  })

  await check('bad bodies are 400, an unknown supplier 404, nothing written', async () => {
    const t = world()
    const post = (body) => t.call('POST', '/api/suppliers/attribute-lots', body, t.users.full)
    for (const body of [{}, { supplier_id: 1 }, { supplier_id: 1, batch_ids: [] }, { supplier_id: 1, batch_ids: [1.5] }, { supplier_id: 1, batch_ids: ['11'] }, { supplier_id: 1, batch_ids: [0] },
      { supplier_id: '1', batch_ids: [11] }, { supplier_id: 0, batch_ids: [11] }, { supplier_id: 1, batch_ids: Array.from({ length: 201 }, (_, i) => i + 1) }, null]) {
      assert.equal((await post(body)).status, 400, JSON.stringify(body)?.slice(0, 80))
    }
    assert.equal((await post({ supplier_id: 77, batch_ids: [11] })).status, 404)
    assert.deepEqual(records(t.sql), [0, 0, 0])
  })

  await check('rights: the suppliers section and the three checks of the product backfill', async () => {
    const t = world()
    const original = lots(t.sql)
    for (const name of ['noSupplierSection', 'noEdit', 'reviewProducts', 'noView', 'noSwitch', 'noContacts']) {
      const r = await attribute(t, [11], t.users[name])
      assert.equal(r.status, 403, `${name}: ${JSON.stringify(r.json)}`)
    }
    assert.equal((await attribute(t, [11], null)).status, 401)
    assert.deepEqual(lots(t.sql), original)
    const r = await attribute(t, [11])
    assert.equal((await t.call('POST', `/api/action-history/${r.json.action_history_id}/undo`, { require_applied: true }, t.users.noSwitch)).status !== 200, true, 'Undo needs the same rights')
    assert.equal(lots(t.sql)[0][1], 1)
  })

  console.log(`\n${passed} passed, ${failed} failed.`)
  if (failed) process.exit(1)
})().catch((error) => { console.error(error); process.exit(1) })
