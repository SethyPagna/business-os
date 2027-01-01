'use strict'
// Every reset, on the whole Worker with every update and the foreign keys on, as in production. Until 6.0.4704 a sale paid later, a line added to a sale or
// a stock correction was enough for "Sales only", "Products" and "Full data reset" to stop with a foreign key error, and a factory reset ("the database is
// fully reset to its initial empty state") left website members, debts, shifts, notes and counts behind.
//   1. The lists against the schema: every table is cleared by a factory reset or kept with a reason; children go before their parents; no reset leaves a
//      row that points at a cleared one; a factory reset clears nothing for good that is not in the backup it takes first.
//   2. A used shop: each reset answers 200 after each kind of work, clears what it names and keeps the rest.
//   3. A row in every table: after a factory reset the shop holds what a new shop holds.
// Run (from cloudflare/): node scripts/test-resets-in-a-used-shop-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createExactShop, SHOP, STORE } = require('./harness/exact-shop.cjs')
const { ADMIN_PASSWORD } = require('./harness/exact-world.cjs')
const { makeFakeR2 } = require('./harness/fake_r2.cjs')
const { transpileOnce } = require('./harness/transpile_once.cjs')

const REPAIR = 'what a past update changed, for a reversal by hand; it is in no backup, so a reset must not be its end'
const KEPT = {
  business_os_migration_status: 'which updates this database has', cache_versions: 'counters of the running app', quota_usage: 'what was used of the day', rate_limit_events: 'tries, gone by themselves',
  system_flags: 'switches of the updates', inventory_population_token: 'one stamp, renewed by every change', custom_tables: 'emptied with the tables it names (dropAllCustomTables)',
  sale_write_revisions: 'only counts upwards, so an old page can never match a new record', stock_session_revisions: 'only counts upwards', return_write_revisions: 'only counts upwards',
  loyalty_points_reset_log: REPAIR,
  legacy_deleted_sale_items: REPAIR, legacy_inventory_effects: REPAIR, legacy_sale_date_corrections: REPAIR, legacy_sale_item_corrections: REPAIR, sale_not_paid_repair_0173: REPAIR,
  customer_membership_number_repair: REPAIR, customer_receivables_paid_multiple_repair: REPAIR, customer_merge_map_0166: REPAIR, catalog_cost_recompute_0175: REPAIR, catalog_cost_repair_0195_backup: REPAIR,
  cost_4dp_repair_0313: REPAIR, product_cost_mirror_0269: REPAIR, product_merge_map_0165: REPAIR, product_merge_map_0168: REPAIR, product_merge_map_0174: REPAIR, product_merge_pairs_0168: REPAIR,
  product_merge_pairs_0174: REPAIR, permission_extras_0270_fix: REPAIR, permission_extras_0270_state: REPAIR,
}
// In no backup, and nothing a shop would miss: sign-ins, queues, guards of one request, copies and logs.
const NOT_IN_BACKUP = /_guards$|^rfid_|^import_job_|^portal_(sessions|password_resets|auth_lockouts|telegram_pending)$|^sales_day|^sales_daily|^catalog_card|^telegram_|^image_audit|^(ai_response_logs|verification_codes|user_sessions|organizations|organization_groups|trusted_devices|shop_devices|login_lockouts|password_reset_requests|bulk_delete_jobs|stock_crossing_alerts)$/

const file = path.join(__dirname, '..', 'src', 'lib', 'coreDataInvariants.ts')
const mod = { exports: {} }
new Function('require', 'module', 'exports', transpileOnce(fs.readFileSync(file, 'utf8'), file))((name) => (name.startsWith('.') ? new Proxy({}, { get: () => () => '' }) : require(name)), mod, mod.exports)
const { FACTORY_RESET_TABLES, PRODUCTS_RESET_TABLES, SALES_RESET_TABLES, FULL_RESET_EXTRA_TABLES, RESET_LOCKED_TABLES } = mod.exports
const LISTS = {
  'sales only': [...SALES_RESET_TABLES, 'action_history'], products: [...PRODUCTS_RESET_TABLES, 'action_history'],
  full: [...SALES_RESET_TABLES, ...FULL_RESET_EXTRA_TABLES, 'action_history'], factory: FACTORY_RESET_TABLES,
}
const RESETS = {
  'sales only': ['/api/system/reset-data', { mode: 'sales', confirm: 'RESET SALES' }], products: ['/api/system/reset-data', { mode: 'products', confirm: 'RESET PRODUCTS' }],
  'products with sales and movements': ['/api/system/reset-data', { mode: 'products', confirm: 'RESET PRODUCTS', includeSales: true, includeMovements: true }],
  full: ['/api/system/reset-data', { mode: 'all', confirm: 'DELETE ALL DATA' }], factory: ['/api/system/factory-reset', { confirm: 'FACTORY RESET' }],
}
// What goes besides the lists.
// Delivery contacts: one that an expense names stays. Library rows: those of a picture that is still shown stay.
// Requests: those about expenses and branches stay.
const GONE_TOO = { full: ['delivery_contacts: 0 of 1', 'file_assets: 0 of 1', 'pending_actions: 0 of 1'] }

;(async () => {
  const shop = await createExactShop(), w = shop.world
  w.exec('PRAGMA foreign_keys = ON')
  const tables = w.rows("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name")
  const count = (table, where = '1') => Number(w.raw.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${where}`).get().n)

  // 1. the lists
  const undecided = tables.map((t) => t.name).filter((t) => !FACTORY_RESET_TABLES.includes(t) && !(t in KEPT))
  assert.deepEqual(undecided, [], 'cleared by a factory reset, or kept with a reason (KEPT)?')
  assert.deepEqual(Object.keys(KEPT).filter((t) => FACTORY_RESET_TABLES.includes(t) || !tables.some((x) => x.name === t)), [], 'KEPT names tables that are cleared or gone')
  const backup = [...fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'backup.ts'), 'utf8').match(/export const BACKUP_TABLES = \[([\s\S]*?)\] as const/)[1].replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => m[1])
  assert.deepEqual(FACTORY_RESET_TABLES.filter((t) => !backup.includes(t) && !NOT_IN_BACKUP.test(t)), [], 'cleared for good: in no backup')
  const links = tables.flatMap(({ name }) => w.raw.prepare('SELECT "table" AS parent, on_delete AS rule FROM pragma_foreign_key_list(?)').all(name).map((f) => ({ child: name, ...f })))
  assert.ok(links.length > 40)
  for (const [reset, list] of Object.entries(LISTS)) {
    assert.equal(new Set(list).size, list.length, `${reset}: a table twice`)
    // The locked ones are cleared first, whatever their place in the list.
    const order = [...RESET_LOCKED_TABLES.filter((t) => list.includes(t)), ...list.filter((t) => !RESET_LOCKED_TABLES.includes(t))]
    for (const { child, parent, rule } of links) {
      if (child === parent || !order.includes(parent) || rule === 'CASCADE' || rule === 'SET NULL') continue
      assert.ok(order.includes(child), `${reset}: ${child} would point at rows of ${parent} that are gone`)
      assert.ok(order.indexOf(child) < order.indexOf(parent), `${reset}: ${child} goes before ${parent}`)
    }
  }
  console.log(`ok - the lists: ${FACTORY_RESET_TABLES.length} of ${tables.length} tables cleared by a factory reset, ${Object.keys(KEPT).length} kept with a reason`)

  // 2. a used shop
  const cash = (usd) => [{ method: 'Cash', amount_usd: usd }], last = () => w.row('SELECT MAX(id) AS id FROM sales').id
  const did = (answer) => { assert.ok(answer.status < 300, JSON.stringify(shop.last)); return answer }
  const sale = async () => did(await shop.sell({ items: [{ product: 101, quantity: 2 }], payment: cash(25), customer: 701 }))
  const WORK = {
    'a sale paid later': async () => { did(await shop.sell({ items: [{ product: 102, quantity: 1 }], status: 'awaiting_payment', customer: 702 })); did(await shop.settle(last(), cash(4.75))) },
    'a line added to a sale': async () => { await sale(); did(await shop.addItems(last(), [{ product: 104, quantity: 1 }])) },
    'a sale line replaced': async () => { await sale(); did(await shop.replaceLine(last(), shop.saleItems(last())[0].id, { product: 102, quantity: 1 })) },
    'a return': async () => { await sale(); did(await shop.returnItems(last(), [{ item: shop.saleItems(last())[0].id, quantity: 1 }])) },
    'an exchange': async () => { await sale(); did(await shop.returnItems(last(), [{ item: shop.saleItems(last())[0].id, quantity: 1 }], { replacements: [{ product: 106, quantity: 1 }] })) },
    'stock corrected': async () => did(await shop.setLot(103, SHOP, 1033, 29)),
    'stock moved': async () => did(await shop.transfer({ product: 101, from: SHOP, to: STORE, quantity: 1 })),
    'a note': async () => did(await shop.call('POST', '/api/notes', { body: 'call the supplier' })),
  }
  const reset = async (name, extra) => {
    if (!extra && !w.live().env.ASSETS?._store) w.live().env.ASSETS = makeFakeR2()
    const [url, body] = RESETS[name], answer = await shop.call('POST', url, { ...body, ...extra, acknowledged: true, currentPassword: ADMIN_PASSWORD })
    assert.equal(answer.status, 200, `${name}: ${JSON.stringify(answer.json || answer.text).slice(0, 300)}`)
    assert.equal(w.raw.prepare('PRAGMA foreign_key_check').all().length, 0, `${name}: a row points at one that is gone`)
    assert.equal(w.row("SELECT COUNT(*) AS n FROM system_flags WHERE key IN ('maintenance','sale_record_events_reset_guard','stock_transaction_permit')").n, 0, `${name}: no door left open`)
  }
  const users = count('users'), settings = count('settings'), products = count('products')
  for (const name of Object.keys(RESETS)) {
    for (const [what, work] of Object.entries(WORK)) await w.run(async () => {
      await work()
      await reset(name)
      const left = Object.fromEntries(['sales', 'returns', 'sale_amendments', 'inventory_movements', 'products', 'users'].map((t) => [t, count(t)]))
      if (name !== 'products') assert.deepEqual([left.sales, left.returns, left.sale_amendments, left.inventory_movements], [0, 0, 0, 0], `${name} after ${what}`)
      if (name === 'sales only') assert.deepEqual([left.products, Number(w.row('SELECT SUM(quantity) AS n FROM branch_stock').n)], [products, 0], 'the products stay, their stock is 0')
      else assert.equal(left.products, 0, `${name} after ${what}`)
      assert.equal(left.users, name === 'factory' ? 1 : users)
      if (name !== 'factory') assert.ok(count('settings') >= settings, 'settings stay')
    })
    console.log(`ok - ${name}: after ${Object.keys(WORK).length} kinds of work`)
  }

  // 4. pictures: what stays keeps its pictures, what goes takes its own along
  const pictures = async (name, extra) => {
    w.live().env.ASSETS = makeFakeR2()
    const all = ['uploads/logo.png', 'uploads/face.webp', 'uploads/My promo.png', "uploads/Sokha's face (1).png", 'uploads/ហាង 100%.png', 'uploads/both.webp', 'uploads/palette.webp', 'uploads/nobody.webp', 'variants/w320/logo.png.webp', 'variants/w320/palette.webp.webp', 'imports/old.csv']
    for (const key of all) w.live().env.ASSETS._set(key, key)
    w.stockWrite(() => {
      w.exec(`INSERT INTO settings(key,value) VALUES('test_logo','{"logo":"\\/uploads\\/logo.png?v=3","cover":"/uploads/ហាង 100%.png","note":"100% new"}');
        UPDATE users SET avatar_path='uploads/face.webp' WHERE id=(SELECT MIN(id) FROM users); UPDATE users SET avatar_path='/uploads/Sokha''s face (1).png' WHERE id=(SELECT MAX(id) FROM users);
        INSERT INTO promotions(title,image_path) VALUES('December','https://shop.test/uploads/My%20promo.png?sale=100%'),('Both','/uploads/both.webp');
        UPDATE products SET image_path='/uploads/palette.webp' WHERE id=101; UPDATE products SET image_path='/uploads/both.webp' WHERE id=102;
        INSERT INTO file_assets(original_name,stored_name,public_path) VALUES('logo','logo.png','/uploads/logo.png'),('face','Sokha''s face (1).png','/uploads/Sokha''s face (1).png'),('palette','palette.webp','/uploads/palette.webp')`)
    })
    await reset(name, extra)
    return { files: [...w.live().env.ASSETS._store.keys()].filter((k) => all.includes(k)).sort(), library: w.rows('SELECT stored_name FROM file_assets').map((r) => r.stored_name).sort() }
  }
  const kept = ['uploads/My promo.png', "uploads/Sokha's face (1).png", 'uploads/both.webp', 'uploads/face.webp', 'uploads/logo.png', 'uploads/ហាង 100%.png', 'variants/w320/logo.png.webp']
  await w.run(async () => assert.deepEqual(await pictures('full'), { files: kept, library: ["Sokha's face (1).png", 'logo.png'] }, 'a full reset keeps settings, accounts and promotions, so also their pictures'))
  await w.run(async () => assert.deepEqual(await pictures('products', { includeImages: true }), { files: [...kept, 'imports/old.csv', 'uploads/nobody.webp'].sort(), library: ["Sokha's face (1).png", 'logo.png'] },
    'products with their pictures, but not the one a promotion shows; the Library lists no file that is gone'))
  await w.run(async () => assert.deepEqual(await pictures('factory'), { files: [], library: [] }))
  await w.run(async () => {
    const env = w.live().env, prepare = env.DB.prepare
    const said = () => w.row("SELECT COUNT(*) AS n FROM audit_logs WHERE action='reset_data'").n, before = said()
    let failed = 0
    env.DB.prepare = function (sql) {
      if (/FROM promotions\s+WHERE \(instr/.test(sql) && !count('products')) { failed += 1; throw new Error('D1_ERROR: D1 DB is overloaded') }
      return prepare.call(this, sql)
    }
    let left
    try { left = await pictures('full') } finally { env.DB.prepare = prepare }
    assert.ok(failed)
    assert.ok(left.files.includes('uploads/palette.webp'), 'not known what is shown: no picture goes')
    assert.equal(said(), before + 1, 'the reset is done and says so')
  })
  // the list of the pictures cannot be read: the small copies stay too
  await w.run(async () => {
    const make = require('./harness/fake_r2.cjs').makeFakeR2
    w.live().env.ASSETS = make()
    w.live().env.ASSETS._set('variants/w320/logo.png.webp', 'x')
    const list = w.live().env.ASSETS.list
    w.live().env.ASSETS.list = function (options) { if (options?.prefix === 'uploads/' && !count('products')) throw new Error('R2 is busy'); return list.call(this, options) }
    await reset('full')
    assert.ok(w.live().env.ASSETS._store.has('variants/w320/logo.png.webp'))
  })
  console.log('ok - a picture that something kept still shows stays')

  // The answer of a factory reset is lost and it is sent again: by then the person who started it is gone, like everybody.
  await w.run(async () => {
    const env = w.live().env, batch = env.DB.batch
    let lost = 0
    env.DB.batch = async function (list) { const done = await batch.call(this, list); if (!lost && !count('users')) { lost = 1; throw new Error('D1_ERROR: Network connection lost') } return done }
    try { await reset('factory') } finally { env.DB.batch = batch }
    assert.equal(lost, 1)
    assert.equal(count('users'), 1, 'and the first account is made anew')
  })
  // After the wipe the import tables cannot be cleared: the first account is there all the same. Before it, a refused reset drops nothing.
  await w.run(async () => {
    const env = w.live().env, batch = env.DB.batch
    env.ASSETS = makeFakeR2()
    w.exec("CREATE TABLE ct_keys(id INTEGER); INSERT INTO custom_tables(name) VALUES('ct_keys')")
    const change = 'UPDATE users SET permissions = \'{"x":1}\' WHERE id = (SELECT MIN(id) FROM users)', was = w.row('SELECT permissions AS p FROM users ORDER BY id LIMIT 1').p
    env.DB.batch = function (list) { if (list.length > 100 && w.row("SELECT COUNT(*) AS n FROM system_flags WHERE key='sale_record_events_reset_guard'").n === 0) w.exec(change); return batch.call(this, list) }
    let refused
    try { refused = await shop.call('POST', RESETS.factory[0], { ...RESETS.factory[1], acknowledged: true, currentPassword: ADMIN_PASSWORD }) } finally { env.DB.batch = batch }
    assert.equal(refused.status, 409, refused.text)
    assert.equal(count('ct_keys'), 0)
    w.raw.prepare('UPDATE users SET permissions = ? WHERE id = (SELECT MIN(id) FROM users)').run(was)
    env.DB.batch = function (list) { if (list.length === 2 && !count('users')) throw new Error('D1_ERROR: D1 DB is overloaded'); return batch.call(this, list) }
    try { await reset('factory') } finally { env.DB.batch = batch }
    assert.equal(count('users'), 1)
    assert.throws(() => count('ct_keys'), /no such table/)
  })
  // A full reset keeps expenses and branches, so also what waits for a yes about them.
  await w.run(async () => {
    w.exec("INSERT INTO pending_actions(section,action_type,entity_type) VALUES('fees','delete','fee'),('branches','update','branch'),('products','update','product')")
    await reset('full')
    assert.deepEqual(w.rows('SELECT section FROM pending_actions ORDER BY section').map((r) => r.section), ['branches', 'fees'])
  })
  console.log('ok - a lost answer of a factory reset; requests about what stays')

  // 5. What is saved while the backup is made is in no backup: then nothing is deleted. The same when the backup cannot be brought back.
  const ask = (name) => shop.call('POST', RESETS[name][0], { ...RESETS[name][1], acknowledged: true, currentPassword: ADMIN_PASSWORD })
  const section = () => shop.call('POST', '/api/system/reset-section', { section: 'customers', confirm: 'RESET CUSTOMERS', acknowledged: true, currentPassword: ADMIN_PASSWORD })
  const whenWritten = (then) => {
    const store = w.live().env.ASSETS = makeFakeR2(), make = store.createMultipartUpload.bind(store)
    let once = 0
    store.createMultipartUpload = async (key, options) => {
      const upload = await make(key, options), complete = upload.complete.bind(upload)
      upload.complete = async (parts) => { const done = await complete(parts); if (!once++) await then(store, key); return done }
      return upload
    }
    return () => assert.ok(once, 'a backup was written')
  }
  const MEANWHILE = {
    'a sale': [Object.keys(RESETS), async () => { await sale() }],
    'a payment': [['sales only', 'full', 'factory'], async () => { did(await shop.settle(last(), cash(4.75))) }],
    'a new price': [['products', 'full', 'factory'], async () => { w.exec("UPDATE products SET selling_price_usd = 9, updated_at = datetime('now', '+2 seconds') WHERE id = 103") }],
    'a contact': [['full', 'factory', 'section'], async () => { w.exec("INSERT INTO customers(name) VALUES('Meanwhile')") }],
    'a driver': [['full', 'factory'], async () => { w.exec("INSERT INTO delivery_contacts(name) VALUES('Meanwhile')") }],
    'a request': [['full', 'factory'], async () => { w.exec("INSERT INTO pending_actions(section,action_type,entity_type) VALUES('products','update','product')") }],
    'a picture': [['full', 'factory'], async () => { w.exec("INSERT INTO file_assets(original_name,stored_name,public_path) VALUES('new','new.png','/uploads/new.png')") }],
  }
  for (const [what, [names, work]] of Object.entries(MEANWHILE)) for (const name of names) await w.run(async () => {
    await sale()
    did(await shop.sell({ items: [{ product: 102, quantity: 1 }], status: 'awaiting_payment', customer: 702 }))
    const written = whenWritten(work), before = ['products', 'users', 'returns'].map(count)
    const answer = name === 'section' ? await section() : await ask(name)
    written()
    assert.deepEqual([answer.status, answer.json?.code], [409, 'reset_shop_changed'], `${name}, ${what}: ${answer.text}`)
    assert.deepEqual([count('sales'), ...['products', 'users', 'returns'].map(count)], [what === 'a sale' ? 3 : 2, ...before], `${name}, ${what}: nothing went`)
    if (what === 'a contact') assert.equal(w.row("SELECT COUNT(*) AS n FROM customers WHERE name = 'Meanwhile'").n, 1)
    w.live().env.ASSETS = makeFakeR2()
    if (name === 'section') assert.equal((await section()).status, 200); else await reset(name)
  })
  for (const name of [...Object.keys(RESETS), 'section']) for (const spoil of ['cut', 'gone']) await w.run(async () => {
    await sale()
    const written = whenWritten(async (store, key) => {
      if (spoil === 'gone') return store.delete(key)
      const bytes = new Uint8Array(await (await store.get(key)).arrayBuffer())
      store._set(key, bytes.slice(0, Math.floor(bytes.length * 0.6)))
    })
    const customers = count('customers'), answer = name === 'section' ? await section() : await ask(name)
    written()
    assert.deepEqual([answer.status, answer.json?.code], [409, 'reset_backup_not_restorable'], `${name}, ${spoil}: ${answer.text}`)
    assert.deepEqual([count('sales'), count('customers')], [1, customers])
    assert.ok(![...w.live().env.ASSETS._store.keys()].some((key) => key.startsWith('backups/cloudflare/')), 'and the spoiled one does not stay in the list as a good one')
  })
  // A shop with the cost review of a merge can be restored (test-restore-used-shop-pure.cjs), so its resets go on, and the backup they make first is a good one.
  const suppliers = () => shop.call('POST', '/api/system/reset-section', { section: 'suppliers', confirm: 'RESET SUPPLIERS', acknowledged: true, currentPassword: ADMIN_PASSWORD })
  for (const name of [...Object.keys(RESETS), 'suppliers']) await w.run(async () => {
    await sale()
    w.live().env.ASSETS = makeFakeR2()
    w.exec("INSERT INTO audit_logs(action,entity,details) VALUES('cost_override','product','{\"cost_review\":{\"version\":1,\"kind\":\"merge\"}}')")
    const answer = name === 'suppliers' ? await suppliers() : await ask(name)
    assert.equal(answer.status, 200, `${name}: ${answer.text}`)
    const [set] = [...w.live().env.ASSETS._store.keys()].filter((key) => /^backups\/cloudflare\/[^/]+\.json$/.test(key))
    assert.ok(set, `${name}: a backup was made`)
    if (name === 'factory') return // nobody is left to ask
    const dry = await shop.call('POST', '/api/backups', { type: 'import-folder', sourceDir: set, dryRun: true })
    assert.equal(dry.json?.item?.result?.validation?.restorable, true, `${name}: ${dry.text.slice(0, 400)}`)
  })
  // A shift that stays without its sales would count its drawer wrong: it is closed first, also one opened while the backup is made.
  const OPEN = "INSERT INTO shift_sessions(shift_code,branch_id,user_id,user_name,business_date,opened_at) VALUES('S-1',1,1,'x','2026-12-01','2026-12-01 01:00:00')"
  for (const name of Object.keys(RESETS)) for (const when of ['before', 'meanwhile']) await w.run(async () => {
    await sale()
    if (when === 'before') { w.exec(OPEN); w.live().env.ASSETS = makeFakeR2() } else whenWritten(async () => w.exec(OPEN))
    const answer = await ask(name)
    if (name === 'products' || (name === 'factory' && when === 'before')) return assert.equal(answer.status, 200, answer.text)
    assert.deepEqual([answer.status, answer.json?.code, count('sales')], [409, name === 'factory' ? 'reset_shop_changed' : 'reset_shift_open', 1], `${name}, ${when}: ${answer.text}`)
    if (when === 'before') assert.ok(![...w.live().env.ASSETS._store.keys()].some((key) => key.startsWith('backups/')), 'said before a backup is made')
  })
  // The answer of the delete is lost and it is sent again: done once, and said so.
  for (const name of Object.keys(RESETS)) await w.run(async () => {
    await sale()
    const env = w.live().env, batch = env.DB.batch
    env.ASSETS = makeFakeR2()
    let lost = 0
    env.DB.batch = async function (list) { const done = await batch.call(this, list); if (!lost && w.row("SELECT COUNT(*) AS n FROM system_flags WHERE key='reset_done'").n) { lost = 1; throw new Error('D1_ERROR: Network connection lost') } return done }
    try { await reset(name) } finally { env.DB.batch = batch }
    assert.equal(lost, 1)
    assert.equal(w.row("SELECT COUNT(*) AS n FROM system_flags WHERE key='reset_done'").n, 0)
  })
  // The store of the attempts takes one write a second for a key (KV): an attempt is written once, a refused one never, and a store that does not
  // answer hides neither the reason nor the success.
  for (const store of ['one write a second', 'down']) await w.run(async () => {
    await sale()
    w.exec(OPEN)
    const env = w.live().env, put = env.CACHE.put, written = []
    env.ASSETS = makeFakeR2()
    env.CACHE.put = async function (key, ...rest) {
      const attempt = key.startsWith('ratelimit:reset_data')
      if (attempt && (store === 'down' || written.includes(key))) throw new Error('KV PUT failed: 429 Too Many Requests')
      if (attempt) written.push(key)
      return put.call(this, key, ...rest)
    }
    try {
      const refused = await ask('sales only')
      assert.deepEqual([refused.status, refused.json?.code, written.length], [409, 'reset_shift_open', 0], refused.text)
      w.exec("DELETE FROM shift_sessions WHERE shift_code='S-1'")
      const done = await ask('sales only')
      assert.deepEqual([done.status, count('sales'), written.length], [200, 0, store === 'down' ? 0 : 1], done.text)
    } finally { env.CACHE.put = put }
  })
  // Neither the answer nor the mark can be read: it says that it does not know.
  await w.run(async () => {
    await sale()
    const env = w.live().env, batch = env.DB.batch, prepare = env.DB.prepare
    env.ASSETS = makeFakeR2()
    let gone = 0
    env.DB.batch = async function (list) { if (gone) throw new Error('D1_ERROR: Network connection lost'); const done = await batch.call(this, list); if (!count('sales')) { gone = 1; throw new Error('D1_ERROR: Network connection lost') } return done }
    env.DB.prepare = function (sql) { if (gone) throw new Error('D1_ERROR: Network connection lost'); return prepare.call(this, sql) }
    let answer
    try { answer = await ask('sales only') } finally { env.DB.batch = batch; env.DB.prepare = prepare }
    assert.deepEqual([answer.status, answer.json?.code, count('sales')], [503, 'reset_outcome_unknown', 0], answer.text)
  })
  console.log('ok - nothing is deleted that no backup would bring back; a lost answer is no failure')

  // 6. The window says in figures what goes and stays; what is gone afterwards is that, and the history says the same.
  const DRIVERS = ['reset-section', { section: 'delivery_contacts', confirm: 'RESET DELIVERY CONTACTS' }]
  for (const [name, gone] of [['sales only', ['sales', 'returns']], ['products', ['products']], ['full', ['sales', 'returns', 'products', 'customers', 'suppliers']], ['factory', ['sales', 'returns', 'products', 'customers', 'suppliers', 'fees']], ['drivers', ['delivery_contacts']]]) await w.run(async () => {
    await sale(); await sale()
    w.exec("INSERT INTO suppliers(name) VALUES('Synthetic'); INSERT INTO delivery_contacts(name) VALUES('Named'), ('Free'); INSERT INTO fees(amount_usd, fee_date) VALUES(3, '2026-12-28')")
    w.exec("UPDATE fees SET delivery_contact_id = (SELECT id FROM delivery_contacts WHERE name = 'Named'); INSERT INTO returns(sale_id) SELECT MAX(id) FROM sales")
    // Neither is on a page: a removed product keeps its row, and the general customer is nobody's.
    w.stockWrite(() => w.exec("INSERT INTO products(name, is_active) VALUES('Removed', 0); INSERT INTO customers(name, is_anonymous) VALUES('General', 1)"))
    const shown = { products: count('products', 'is_active = 1'), customers: count('customers', 'COALESCE(is_anonymous, 0) = 0') }
    for (const table in shown) assert.ok(shown[table] < count(table), table)
    const asked = await shop.call('GET', '/api/system/reset-figures'), drivers = count('delivery_contacts')
    assert.equal(asked.status, 200, asked.text)
    for (const table of ['sales', 'returns', 'products', 'customers', 'suppliers', 'fees']) assert.equal(asked.json.figures[table], shown[table] ?? count(table), table)
    w.live().env.ASSETS = makeFakeR2()
    const answer = name === 'drivers' ? await shop.call('POST', `/api/system/${DRIVERS[0]}`, { ...DRIVERS[1], acknowledged: true, currentPassword: ADMIN_PASSWORD }) : await ask(name)
    assert.equal(answer.status, 200, `${name}: ${answer.text}`)
    const line = JSON.parse(w.row("SELECT details FROM audit_logs WHERE action IN ('reset_data', 'factory_reset') ORDER BY id DESC LIMIT 1").details)
    for (const table of gone) assert.deepEqual([line[table], asked.json.figures[table] > 0], [asked.json.figures[table], true], `${name}: ${table}`)
    if (name === 'sales only') assert.equal(line.products, undefined, 'what stays is not in the line')
    if (name === 'drivers') assert.deepEqual([line.delivery_contacts, line.kept_referenced], [drivers - count('delivery_contacts'), count('delivery_contacts')])
  })
  for (const as of ['clerk', 'nobody']) assert.equal((await shop.call('GET', '/api/system/reset-figures', undefined, { as })).status, 403, 'only who may reset sees them')
  console.log('ok - the figures of the window, of the deletion and of the history are the same')

  // 3. a row in every table
  const fill = async () => {
    for (const work of Object.values(WORK)) await work()
    let failed = []
    // Any value will do, so the CHECKs are off; again and again, for a row needs its parent first.
    w.exec('PRAGMA ignore_check_constraints = ON')
    w.stockWrite(() => { for (let before = -1; failed.length !== before;) {
      before = failed.length; failed = []
      for (const { name } of tables) {
        if (name in KEPT || name === 'branch_cutovers' || count(name)) continue // a branch move starts only by its own road; while one is under way no reset runs
        const columns = w.raw.prepare('SELECT name, type, "notnull" AS must, dflt_value AS preset, pk FROM pragma_table_info(?)').all(name)
          .filter((c, _i, all) => (c.must || c.pk) && c.preset === null && !(c.pk && /INT/i.test(c.type) && all.filter((x) => x.pk).length === 1))
        const parents = new Map(w.raw.prepare('SELECT "from" AS col, "table" AS parent, "to" AS key FROM pragma_foreign_key_list(?)').all(name).map((f) => [f.col, f]))
        const value = (c) => (parents.has(c.name) ? w.raw.prepare(`SELECT "${parents.get(c.name).key || 'id'}" AS v FROM "${parents.get(c.name).parent}" LIMIT 1`).get()?.v ?? null : /INT|REAL|NUM/i.test(c.type) ? 1 : /json|payload/i.test(c.name) ? '{}' : '2026-12-01')
        const sql = columns.length ? `INSERT INTO "${name}"(${columns.map((c) => `"${c.name}"`).join(',')}) VALUES(${columns.map(() => '?').join(',')})` : `INSERT INTO "${name}" DEFAULT VALUES`
        try { w.raw.exec('SAVEPOINT one'); w.raw.prepare(sql).run(...columns.map(value)); w.raw.exec('RELEASE one') } catch (error) { w.raw.exec('ROLLBACK TO one; RELEASE one'); failed.push(`${name}: ${error.message}`) }
      }
    } })
    w.exec('PRAGMA ignore_check_constraints = OFF; UPDATE shift_sessions SET closed_at = opened_at WHERE closed_at IS NULL') // an open one stops a reset
    assert.deepEqual(failed, [], 'a row in every table')
    return Object.fromEntries(tables.map(({ name }) => [name, count(name)]))
  }
  const fresh = {}
  await w.run(async () => { await reset('factory'); for (const { name } of tables) fresh[name] = count(name) })
  // Written by the triggers of the cleared tables, or with the row they belong to.
  const FOLLOWS = /^sales_day|^catalog_card|_revisions$|^(system_flags|cache_versions|quota_usage|rate_limit_events|inventory_population_token|audit_logs)$/
  for (const name of Object.keys(RESETS)) await w.run(async () => {
    const full = await fill()
    await reset(name)
    if (name === 'factory') {
      const different = tables.map((t) => t.name).filter((t) => !(t in KEPT) && count(t) !== fresh[t]).map((t) => `${t}: ${count(t)} instead of ${fresh[t]}`)
      return assert.deepEqual(different, [], 'a factory reset leaves what a new shop holds')
    }
    const list = name === 'products with sales and movements' ? [...new Set([...LISTS.products, ...LISTS['sales only']])] : LISTS[name]
    assert.deepEqual(list.filter((t) => count(t)), [], `${name}: cleared`)
    const gone = tables.map((t) => t.name).filter((t) => !list.includes(t) && !FOLLOWS.test(t) && count(t) < full[t]).map((t) => `${t}: ${count(t)} of ${full[t]}`)
    assert.deepEqual(gone, GONE_TOO[name] || [], `${name}: whatever else went`)
  })
  console.log(`ok - with a row in ${tables.length - Object.keys(KEPT).length} tables each reset clears what it names and keeps the rest; after a factory reset the shop is like new`)
  console.log('all resets work in a used shop')
})().catch((error) => { console.error(error); process.exit(1) })
