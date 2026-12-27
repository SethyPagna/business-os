'use strict'
// Who writes an undo record. The server writes the record of its own actions in the same batch as the action; a page records only the
// kinds it performs itself (today: a branch edit). And an undo or redo changes only what its action changed. Real routes over a real
// migrated SQLite; all names are invented.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const admin = { id: 7, username: 'admin', name: 'Admin', role_code: 'admin', permissions: JSON.stringify({ all: true }) }
const role = (grants, id = 31) => ({ id, username: 'staff', name: 'Staff', role_code: 'staff', role_permissions: JSON.stringify(grants), permissions: '{}' })

const h = createProductsRouteHarness({ user: admin })
const permissions = h.load('lib/permissions.ts')
h.setActionTier((...args) => permissions.getActionTier(...args))
const manager = { ...role(h.load('lib/roleDefaults.ts').DEFAULT_ROLE_PERMISSIONS.manager, 32), role_code: 'manager' }
const history = h.load('routes/actionHistory.ts').default
const undo = h.load('lib/undoAppliers.ts')
const db = h.raw.db
const context = { waitUntil: (promise) => { promise?.catch?.(() => {}) }, passThroughOnException: () => {} }

const post = async (route, body, user = admin) => {
  h.setUser(user)
  const res = await history.request(`http://local${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB: h.raw }, context)
  return { status: res.status, json: await res.json().catch(() => null) }
}
const rows = () => db.prepare('SELECT * FROM action_history ORDER BY id').all()
const row = (id) => db.prepare('SELECT * FROM action_history WHERE id = ?').get(id)
const settings = () => db.prepare('SELECT key, value FROM settings ORDER BY key').all()
const products = () => db.prepare('SELECT id, name, brand, brands, brand_compact FROM products ORDER BY id').all()

seedStockFixture(db, () => {
  const insert = db.prepare("INSERT INTO products(id,name,brand,brands,brand_compact,is_active,is_group,parent_id,stock_quantity,selling_price_usd,updated_at) VALUES(?,?,?,?,?,1,0,null,0,1,'2026-12-01T00:00:00.000Z')")
  insert.run(1, 'Lumiere A', 'Lumière', 'Lumière', 'lumiere')
  insert.run(2, 'Lumiere B', 'Lumiere', 'Lumiere', 'lumiere')
  insert.run(3, 'Plain', null, null, null)
})
const PAGE_KINDS = ['branch.update']
const SERVER_KINDS = undo.registeredUndoAppliers().filter((name) => !PAGE_KINDS.includes(name))

let failed = 0
async function check(name, fn) {
  try { await fn(); console.log('PASS ' + name) } catch (error) { failed++; console.error('FAIL ' + name, error.stack || error.message) }
}

;(async () => {
  await check('a record of a server-written kind is not taken from a client, for any account and on either side', async () => {
    assert.ok(SERVER_KINDS.length >= 20, `the registry is read (${SERVER_KINDS.length} kinds)`)
    const taken = []
    for (const kind of SERVER_KINDS) {
      const payload = { applier: kind, operation_id: 'op-1', snapshot_id: 1, snapshot_version: 2, generation: 0 }
      const bare = { applier: kind, snapshot_id: 1 }
      for (const [who, user] of [['administrator', admin], ['manager', manager]]) {
        for (const [side, body] of [['both', { undo_payload: payload, redo_payload: payload }], ['undo', { undo_payload: bare }], ['redo', { undo_payload: {}, redo_payload: bare }]]) {
          const res = await post('/', { scope: 'products', entity: 'product', label: 'Edit', ...body }, user)
          if (res.status !== 403) taken.push(`${kind} ${who} ${side} ${res.status}`)
        }
      }
    }
    assert.deepEqual(taken, [])
    assert.equal(rows().length, 0, 'nothing is stored')
  })

  await check('every record the pages send is still taken', async () => {
    const branch = (notes) => ({ applier: 'branch.update', id: 1, fields: { notes } })
    const sent = [
      ['branch edit', { scope: 'branches', label: 'Edit branch', undo_payload: branch('a'), redo_payload: branch('b') }, [admin, manager, role({ branches: true })]],
      ['a page that replays by itself', { scope: 'products', entity: 'product', label: 'Edit product', undo_payload: {}, redo_payload: {} }, [admin, manager, role({ products: true })]],
      ['brand names', { scope: 'product-brands', entity: 'brand', label: 'Rename brand', undo_payload: {}, redo_payload: {} }, [admin]],
      ['Drive sync summary', { scope: 'backup', entity: 'google_drive_sync', label: 'Drive sync complete', undo_payload: { uploaded: 1, updated: 0, skipped: 2 }, redo_payload: {} }, [admin]],
      ['Drive restore', { scope: 'backup', entity: 'google_drive_restore_stage', label: 'Staged', undo_payload: { backupKey: 'k' }, redo_payload: {} }, [admin]],
      ['backup export', { scope: 'backup', entity: 'backup', label: 'Exported', undo_payload: {}, redo_payload: { packageId: 'p', objectPrefix: 'o', destinationDir: 'default' } }, [admin]],
      ['backup check', { scope: 'backup', entity: 'backup', label: 'Validated', undo_payload: { sourceDir: 'd', manifest: null }, redo_payload: {} }, [admin]],
      ['reset', { scope: 'backup', entity: 'reset_data', label: 'Reset complete', reversible: false, undo_payload: { mode: 'products', stock: true }, redo_payload: {} }, [admin]],
      ['migration step', { scope: 'backup', entity: 'finalize_migration', label: 'Done', reversible: false, undo_payload: { step: 'zero_stock' }, redo_payload: {} }, [admin]],
    ]
    for (const [name, body, users] of sent) {
      for (const user of users) {
        const res = await post('/', body, user)
        assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.json)}`)
      }
    }
    const before = rows().length
    assert.equal((await post('/', sent[0][1], role({ products: true }))).status, 403, 'a branch edit still needs the branch right')
    assert.equal((await post('/', sent[0][1], role({ branches: true, 'branches:edit': false }))).status, 403)
    assert.equal(rows().length, before)
  })

  await check('the pages name no other kind in a record they send', () => {
    const root = path.join(__dirname, '..', '..', 'frontend', 'src')
    const named = new Set()
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
          for (const match of fs.readFileSync(full, 'utf8').matchAll(/(?:undo|redo)_payload\s*:\s*\{\s*applier\s*:\s*(['"`])([^'"`]+)\1/g)) named.add(match[2])
        }
      }
    }
    walk(root)
    assert.deepEqual([...named], PAGE_KINDS)
  })

  // The brand merge is the one server-written kind whose record also holds settings.
  const merge = async () => {
    h.setUser(manager)
    const res = await h.request('POST', '/data-gaps/merge-brands', { from: ['Lumiere'], to: 'Lumière' })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.products, 1)
    return res.json.action_history_id
  }
  await check('a brand merge is recorded by the server and undoes, redoes and undoes again exactly', async () => {
    const setSetting = db.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    for (const withLibrary of [false, true]) {
      db.prepare("DELETE FROM settings WHERE key IN ('product_brand_options','product_brand_color_map')").run()
      if (withLibrary) {
        setSetting.run('product_brand_options', JSON.stringify(['Lumiere', 'Other']))
        setSetting.run('product_brand_color_map', JSON.stringify({ lumiere: '#112233' }))
      }
      const before = [products(), settings()]
      const id = await merge()
      const after = [products(), settings()]
      assert.notDeepEqual(after, before)
      for (const [direction, expected, status] of [['undo', before, 'redoable'], ['redo', after, 'undoable'], ['undo', before, 'redoable']]) {
        const res = await post(`/${id}/${direction}`, { require_applied: true }, manager)
        assert.equal(res.status, 200, JSON.stringify(res.json))
        assert.equal(res.json.applied, true)
        assert.deepEqual([products(), settings()], expected, `${direction}, saved list ${withLibrary}`)
        assert.equal(row(id).status, status)
      }
    }
  })

  await check('filling a missing brand undoes and redoes through History', async () => {
    h.setUser(manager)
    const before = products()
    const res = await h.request('POST', '/data-gaps/fill', { items: [{ id: 3, brand: 'Other', updated_at: '2026-12-01T00:00:00.000Z' }] })
    assert.equal(res.json.filled, 1, JSON.stringify(res.json))
    const after = products()
    assert.equal((await post(`/${res.json.action_history_id}/undo`, { require_applied: true }, manager)).status, 200)
    assert.deepEqual(products(), before)
    assert.equal((await post(`/${res.json.action_history_id}/redo`, { require_applied: true }, manager)).status, 200)
    assert.deepEqual(products(), after)
    assert.equal((await post(`/${res.json.action_history_id}/undo`, { require_applied: true }, manager)).status, 200)
  })

  await check('undoing or redoing a brand merge writes the saved brand list and its colours only', async () => {
    const same = { brand: 'Lumiere', brands: 'Lumiere', brand_compact: 'lumiere' }
    const store = (library, status) => Number(db.prepare(`INSERT INTO action_history (scope, entity, label, reversible, status, undo_payload, redo_payload, created_by_id, created_by_name)
      VALUES ('products', 'product', 'Merged', 1, @status, @payload, @payload, @uid, 'Staff')`)
      .run({ status, uid: manager.id, payload: JSON.stringify({ applier: 'product.fill_details', field: 'brand', rows: [{ id: 2, before: same, after: same }], library }) }).lastInsertRowid)
    db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('exchange_rate','4100',CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value='4100'").run()
    db.prepare("DELETE FROM settings WHERE key IN ('product_brand_options','shop_note')").run()
    const cases = {
      'an existing setting': { before: { exchange_rate: '1' }, after: { exchange_rate: '4100' } },
      'a setting with no row': { before: { shop_note: 'x' }, after: { shop_note: null } },
      'removing a setting': { before: { exchange_rate: null }, after: { exchange_rate: '4100' } },
      'beside the brand list': { before: { product_brand_options: '["A"]', exchange_rate: '1' }, after: { product_brand_options: null, exchange_rate: '4100' } },
      'named on one side only': { before: { product_brand_options: '["A"]' }, after: {} },
      'another spelling of the key': { before: { ' PRODUCT_BRAND_OPTIONS ': '["A"]' }, after: { ' PRODUCT_BRAND_OPTIONS ': null } },
      'a value that is not text': { before: { product_brand_options: 5 }, after: { product_brand_options: null } },
      'not a saved list': 'text',
    }
    const before = [products(), settings()]
    for (const [name, library] of Object.entries(cases)) {
      const mirrored = library.before ? { before: library.after, after: library.before } : library
      for (const [direction, saved, status] of [['undo', library, 'undoable'], ['redo', mirrored, 'redoable']]) {
        const id = store(saved, status)
        for (const user of [manager, admin]) {
          const res = await post(`/${id}/${direction}`, { require_applied: true }, user)
          assert.deepEqual([res.status, res.json.code], [409, 'undo_history_unusable'], `${name}, ${direction}: ${JSON.stringify(res.json)}`)
          assert.deepEqual([products(), settings()], before, `${name}, ${direction}: nothing changes`)
          assert.equal(row(id).status, status)
        }
      }
    }
  })

  process.exit(failed ? 1 : 0)
})()
