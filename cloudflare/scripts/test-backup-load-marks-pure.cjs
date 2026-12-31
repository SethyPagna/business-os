'use strict'
// The shop's marks (system_flags) travel in a part of a backup of their own, and backup-load writes them into the new
// database. A made-up shop with marks that matter is backed up by the app, loaded by the tool (its Worker file in plain
// Node over node:sqlite and the stand-in Turso) and both shops are asked the same questions through the app's own code.
// The app's own restore leaves the marks alone. A new key of system_flags in the code has to be decided here.
// Run: node scripts/test-backup-load-marks-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { migrated, seed, permitted, TOKEN, TURSO_URL } = require('./harness/db_copy_world.cjs')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { d1Over } = require('./harness/db_backend_world.cjs')
const { bundleRoutes, openWorld, PASSWORD } = require('./harness/restore_world.cjs')

const ROOT = path.resolve(__dirname, '..')
const ACTOR = { userId: 901, userName: 'copy_admin' }
// Every key of system_flags that the code writes or reads is on one of these two lists. A key ending in ':' stands for every key
// that begins with it.
const TRAVELS = ['read_switches', 'loyalty_points_reset', 'cost_zero_watermark', 'multilot_revert_watermark', 'stock_schema_receipt_boundary', 'plan_grant', 'loyalty_sale_earning:']
const STAYS = {
  'a lock': ['maintenance', 'maintenance_mode', 'stock_transaction_permit', 'sale_record_events_reset_guard', 'sale_incident_recovery_reset_guard', 'sale_not_paid_stock_recovery_reset_guard'],
  'a move': ['database_move_live', 'database_move_gen:'],
  'work in progress': ['restore_kept_user_aliases', 'bring_back', 'reset_done'],
  'counted again': ['sales_daily_coverage', 'sales_daily_quarantine', 'sales_daily_reconcile_cursor', 'sales_daily_verify', 'sales_daily_alert_mismatch', 'sales_daily_alert_poison'],
  'built again': ['catalog_cards_state', 'catalog_cards_out_level'],
  'made new': ['data_epoch', 'product_list_stamp', 'stock_schema_epoch', 'branch_cutover_control_incarnation', 'core_invariants_build'],
  'this database only': ['database_month', 'business_dataset_generation'],
  'informational note': ['dashboard_staff_roles_0310_changed', 'dashboard_staff_roles_0310_users_with_own_keys', 'shift_close_forgotten_0323_changed'],
  'not a mark': ['asset', 'batch', 'branch', 'branch_batch_stock', 'branch_stock', 'product', 'product_image', 'supplier', 'loyalty_points_enabled', 'return_reason_presets',
    'drive_sync_authorized_by', 'system-cursor:backup-asset-copy', 'system-cursor:image-audit-sweep', 'business-os.request-device.v1', 'sessionDeviceAdoptable',
    'f72:shared-general-membership:24969:v1', 'f72:shared-general:24969:v1'],
}
const SWITCHES = JSON.stringify({ epoch: 3, switches: { list_walk: 'on', ledger_keyset: 'on', sales_daily: 'off' } })

function bundle(contents, format = 'cjs') {
  const built = require('esbuild').buildSync({ stdin: { contents, resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, platform: 'node', format, logLevel: 'silent', alias: { 'cloudflare:workers': path.join(ROOT, 'scripts/read-budget/cloudflare-workers-stub.mjs') } })
  const module_ = new Module(path.join(ROOT, 'marks-bundle.cjs'))
  module_.filename = module_.id
  module_.paths = Module._nodeModulePaths(ROOT)
  module_._compile(built.outputFiles[0].text, module_.filename)
  return module_.exports
}

const all = (db, sql) => db.prepare(sql).all().map((row) => ({ ...row }))
const flags = (db) => Object.fromEntries(all(db, 'SELECT key, value FROM system_flags').map((row) => [row.key, row.value]))
const setting = (db, on) => permitted(db, () => db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('loyalty_points_enabled', ?)").run(on ? '1' : '0'))
const sale = (db, id, customer, total) => permitted(db, () => db.exec(`INSERT INTO sales(id, receipt_number, customer_id, sale_status, total_usd, total_khr, amount_paid_usd, client_request_id, created_at)
  VALUES (${id}, 'M-${id}', ${customer}, 'completed', ${total}, ${total * 4000}, ${total}, 'made-up-${id}', '2026-02-0${id} 03:00:00')`))
const status = (db, id, to) => permitted(db, () => db.prepare('UPDATE sales SET sale_status = ? WHERE id = ?').run(to, id))

function madeUpShop() {
  const db = seed(migrated())
  permitted(db, () => db.exec(`
    INSERT INTO branches(id, name, is_active) VALUES (1, 'Floor', 1);
    UPDATE products SET cost_price_usd = 2;
    UPDATE products SET cost_price_usd = 0 WHERE id = 5;
    INSERT INTO products(id, name, name_key, name_normalized, is_active, cost_price_usd) VALUES (41, 'Typed free', 'typed free', 'typed free', 1, 0);
    INSERT INTO product_batches(id, variant_product_id, batch_key, is_active, created_at) VALUES (1, 1, 'lot-1', 1, '2026-01-01 00:00:00');
    INSERT INTO branch_stock(product_id, branch_id, quantity) VALUES (1, 1, 10);
    UPDATE products SET stock_quantity = 10 WHERE id = 1;
    INSERT INTO inventory_movements(id, product_id, product_name, branch_id, branch_name, movement_type, quantity, reason, user_name, created_at) VALUES
      (100, 1, 'Product 1', 1, 'Floor', 'remove', 2, 'broken', 'tester', '2026-02-01 05:00:00'),
      (200, 1, 'Product 1', 1, 'Floor', 'remove', 3, 'broken', 'tester', '2026-03-01 05:00:00');
  `))
  setting(db, true)
  sale(db, 1, 1, 10) // before the points mark
  sale(db, 2, 1, 7) // after it
  setting(db, false)
  sale(db, 3, 2, 100) // while points were off
  setting(db, true)
  sale(db, 4, 2, 4) // while they were on
  sale(db, 5, 3, 9); status(db, 5, 'awaiting_payment') // earned, and reopened as not paid
  sale(db, 6, 3, 11); status(db, 6, 'cancelled') // earned, and cancelled
  const mark = db.prepare('INSERT OR REPLACE INTO system_flags(key, value) VALUES (?, ?)')
  db.exec("UPDATE system_flags SET value = json_set(value, '$.sales', 1) WHERE key = 'loyalty_points_reset'")
  // The history line of the points mark, cleaned away with the old history.
  db.exec("DELETE FROM audit_logs WHERE table_name = 'system_flags' AND record_id = 'loyalty_points_reset'")
  mark.run('cost_zero_watermark', '40')
  mark.run('multilot_revert_watermark', '150')
  mark.run('stock_schema_receipt_boundary', '77')
  mark.run('read_switches', SWITCHES)
  mark.run('plan_grant', '{"plan":"made-up"}')
  mark.run('database_month', '{"start":{"from":"2026-12-01","read":1,"written":1}}')
  for (const key of ['price_change_lock', 'telegram_link_code:12', 'business_dataset_generation', 'reset_done']) mark.run(key, 'made-up')
  mark.run(Buffer.from('made-up'), 'made-up')
  return db
}

/** What the shop answers. It takes two removals back and finishes one sale again, so ask it once, after the backup. */
async function answers(app, db) {
  const d = app.getDb({ DB: d1Over(db) })
  const points = async () => [await app.readCustomerPointsRaw(d, 1), await app.readCustomerPointsRaw(d, 2)]
  const before = await points()
  const unproven = (await app.listProductDataGaps(d, 'unknown_cost', { limit: 100 })).items.filter((item) => item.reasons.includes('zero_unconfirmed')).map((item) => item.id)
  const stored = app.parseReadSwitches(flags(db).read_switches).switches
  const switchesOn = Object.keys(stored).filter((name) => stored[name].state === 'on').sort()
  const takenBack = []
  for (const id of [100, 200]) {
    const result = await app.applyMovementRevert(d, all(db, `SELECT * FROM inventory_movements WHERE id = ${id}`)[0], ACTOR)
    takenBack.push(result.ok ? 'taken back' : result.code)
  }
  setting(db, false)
  return { points: before, unproven, switchesOn, takenBack, planGrant: flags(db).plan_grant ?? null, boundary: flags(db).stock_schema_receipt_boundary }
}

async function backupBytes(lib, db, failMarks = false) {
  const world = openWorld({ planTier: 'free' })
  const inner = d1Over(db)
  const DB = !failMarks ? inner : { ...inner, prepare: (sql) => { if (/SELECT key, value FROM system_flags WHERE key >/.test(sql)) throw new Error('D1_ERROR: made up'); return inner.prepare(sql) } }
  const env = { ...world.env, DB }
  const made = await lib.createCloudflareBackup(env, 'manual')
  return Buffer.from(await new Response((await env.ASSETS.get(made.key)).body).arrayBuffer())
}

/** The tool's whole run: its Worker file in this process, the new shop on the stand-in Turso. */
async function load(tool, entry, bytes, apply = true, refused) {
  const server = createFakeHranaServer({ token: TOKEN })
  const env = { DB: d1Over(migrated()), FILE: { fetch: async () => new Response(bytes, { headers: { 'x-size': String(bytes.length) } }) }, TURSO_DB_URL: TURSO_URL, TURSO_AUTH_TOKEN: TOKEN }
  const real = globalThis.fetch
  globalThis.fetch = (input, init) => server.fetch(String(input?.url ?? input), init)
  const world = { put() {}, async ask(action, more = {}) {
    const response = await entry.fetch(new Request('http://x.local/', { method: 'POST', body: JSON.stringify({ action, ...more }) }), env)
    const json = await response.json()
    return response.status === 200 ? json : { ...json, failed: true }
  } }
  try {
    const out = await tool.loadBackup({ world, readFile: async () => bytes, apply, pause: async () => {} })
    const said = out.lines.map(([template, values = {}]) => template.replace(/\{(\w+)\}/g, (_, name) => {
      const value = values[name]
      return value && typeof value === 'object' ? Object.getOwnPropertySymbols(value).map((symbol) => value[symbol]).join('') : String(value)
    }))
    assert.equal(out.detail.refusal?.code, refused, JSON.stringify(out.detail.refusal))
    assert.equal(out.ok, !refused)
    return { said, db: server.db }
  } finally {
    globalThis.fetch = real
  }
}

/** The marks of a set, however many parts they are in. */
const marksIn = (file) => Object.assign({}, ...Object.keys(file).filter((name) => /^marks\d*$/.test(name)).map((name) => file[name]))

/**
 * The characters a reader walks: the text once, and again whatever it still holds after a chunk, since it looks for the end of
 * the value from its start. No clock.
 */
function walked(app, text, chunk) {
  const scanner = new app.BackupDocumentScanner(true)
  let seen = text.length
  for (let at = 0; at < text.length; at += chunk) {
    scanner.push(text.slice(at, at + chunk))
    seen += scanner.buf.length - scanner.i
  }
  scanner.end()
  return seen
}

/** 20,000 marks cost a backup no more database calls than 20,000 rows of a table, and every one is in the file. */
async function manyMarks(lib, app, dryRun) {
  const MANY = 20_000
  const calls = async (world) => {
    world.meter.calls = 0
    const made = await lib.createCloudflareBackup(world.env, 'manual')
    const calls = world.meter.calls
    const text = await new Response((await world.env.ASSETS.get(made.key)).body).text()
    return { calls, marks: Object.keys(marksIn(JSON.parse(text))).length, text }
  }
  const none = await calls(openWorld())
  const marked = openWorld()
  marked.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MANY})
    INSERT INTO system_flags(key, value) SELECT printf('loyalty_sale_earning:%d:%s', i, hex('made-up-' || i)), 'earned' FROM n`)
  const withMarks = await calls(marked)
  const rows = openWorld()
  rows.pretendRows('customers', (id) => `INSERT INTO customers(id,name,phone) VALUES(${id},'Customer ${id}','0${10_000_000 + id}')`, MANY)
  const withRows = await calls(rows)
  assert.equal(withMarks.marks, none.marks + MANY)
  assert.ok(withMarks.calls - none.calls <= withRows.calls - none.calls, `${withMarks.calls - none.calls} calls for the marks, ${withRows.calls - none.calls} for a table`)
  console.log(`PASS ${MANY} marks: ${withMarks.calls - none.calls} database calls, as many rows of a table: ${withRows.calls - none.calls}`)

  // Reading them costs about what the same bytes cost as rows of a table.
  const document = JSON.parse(withMarks.text)
  const asRows = JSON.stringify({ format: document.format, tables: { t: { columns: ['key', 'value'], rows: Object.entries(marksIn(document)).map(([key, value]) => ({ key, value })) } } })
  const marksOnly = JSON.stringify(Object.fromEntries(Object.entries(document).filter(([name]) => name === 'format' || /^marks\d*$/.test(name)).concat([['tables', {}]])))
  const cost = [4096, 16384, 65536].map((chunk) => [chunk, walked(app, marksOnly, chunk), walked(app, asRows, chunk)])
  console.log(cost.map(([chunk, marks, rows]) => `  chunks of ${chunk}: ${marks} characters walked for the marks, ${rows} for rows`).join('\n'))
  const [, marks, table] = cost[1]
  assert.ok(marks <= 3 * table, `reading the marks walks ${(marks / table).toFixed(1)} times what rows of the same bytes do`)
  console.log('PASS reading the marks costs at most 3 times what rows do')

  // The parts are joined; a null part, written when a page could not be read, means no marks at all.
  const count = async (bytes) => (await dryRun(bytes)).said.find((line) => /^the file carries/.test(line))
  assert.equal(await count(Buffer.from(withMarks.text)), `the file carries ${withMarks.marks} marks`)
  const half = openWorld()
  half.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200) INSERT INTO system_flags(key, value) SELECT printf('loyalty_sale_earning:%d:00', i), 'earned' FROM n`)
  const DB = half.env.DB
  let pages = 0
  half.env.DB = { ...DB, prepare: (sql) => { if (/SELECT key, value FROM system_flags WHERE key >/.test(sql) && ++pages === 2) throw new Error('D1_ERROR: made up'); return DB.prepare(sql) } }
  const said = []
  const real = console.error
  console.error = (...args) => said.push(args.join(' '))
  let made
  try { made = await lib.createCloudflareBackup(half.env, 'manual') } finally { console.error = real }
  const broken = Buffer.from(await new Response((await half.env.ASSETS.get(made.key)).body).arrayBuffer())
  const none_ = 'the file carries no marks: turn the read switches on again (task read-switch)'
  assert.equal(await count(broken), none_)
  assert.deepEqual(said.length, 1, said.join('\n'))
  assert.ok(!/made up|loyalty/.test(said[0]), said[0])
  assert.equal(await count(edited(broken, (file) => { file.marks = null; file.marks2 = { plan_grant: 'x' } })), none_)
  console.log('PASS a page that cannot be read leaves no marks at all, and one line in the log')

  // What the file holds against what it was made with: a part lost, or one that cannot be read, is refused.
  const differ = 'restore_marks_differ'
  await dryRun(edited(Buffer.from(withMarks.text), (file) => { delete file.marks2 }), differ)
  const spoiled = withMarks.text.replace('"marks2":{"', '"marks2":{x"')
  assert.notEqual(spoiled, withMarks.text)
  await dryRun(Buffer.from(spoiled), differ)
  console.log('PASS a set that lost a part of its marks, or has one that cannot be read, is refused')
  assert.match(withMarks.text, /"summary":\{[^{}]*"marks":\d+\}\}$/, 'flat, so the last bytes still give the summary')
}

/** The keys a file that names system_flags spells: in its statements, and in the constants that hold a key. */
function keysOf(text) {
  const code = text.replace(/^\s*(\/\/|--|\*|\/\*).*$/gm, '')
  const keys = [], unspelled = []
  if (!code.includes('system_flags')) return { keys, unspelled: 0 }
  const add = (key) => { if (/^[a-z]/i.test(key)) keys.push(key) }
  const quoted = (list) => [...list.matchAll(/'([^'$]+)'/g)].forEach((match) => add(match[1]))
  for (const [, key] of code.matchAll(/\bconst\s+(?:[A-Z0-9_]*_)?(?:KEY|FLAG)(?:_PREFIX)?\s*=\s*['"]([\w.:-]+)['"]/g)) add(key)
  for (const [, object] of code.matchAll(/_KEYS\s*=\s*Object\.freeze\(\{([^}]*)\}/g)) quoted(object)
  for (const match of code.matchAll(/\bsystem_flags\b/g)) {
    const statement = code.slice(match.index, match.index + 300).split(/;|`/)[0]
    for (const [, key] of statement.matchAll(/\bkey\s*(?:=|>=?|<|LIKE)\s*(?:printf\()?'([^'$]+)'/gi)) add(key)
    for (const [, list] of statement.matchAll(/\bkey\s+(?:NOT\s+)?IN\s*\(([^)]*)\)/gi)) quoted(list)
  }
  for (const match of code.matchAll(/\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?)\s+system_flags\b/gi)) {
    const statement = code.slice(match.index, match.index + 400).split(/;|`/)[0]
    const written = [...statement.matchAll(/(?:VALUES\s*\(|SELECT)\s*'([^'$]+)'\s*,/gi)]
    written.forEach(([, key]) => add(key))
    if (!written.length && !/(?:VALUES\s*\(|SELECT)\s*'|\bkey\s*=\s*'/i.test(statement)) unspelled.push(match.index)
  }
  return { keys, unspelled: unspelled.length }
}

// Writes whose statement does not spell the key, by file: the key is a parameter, or is built from parts.
const UNSPELLED = {
  'cloudflare/src/lib/backupLoad.ts': 1, // the file's marks, through carriesMark
  'cloudflare/src/lib/branchCutoverOperator.ts': 1,
  'cloudflare/src/lib/coreDataInvariants.ts': 2,
  'cloudflare/src/lib/maintenance.ts': 3,
  'cloudflare/src/lib/moveCapture.ts': 1, // database_move_gen:<table>
  'cloudflare/src/lib/productCostReview.ts': 1, // cost-review-edit:<id>, inside one transaction
  'cloudflare/src/lib/removedProducts.ts': 2, // bring_back:<id>, bring_back_out:<id>, inside one transaction
  'cloudflare/src/lib/salesDailyTotals.ts': 1,
  'cloudflare/src/routes/system.ts': 4,
  'cloudflare/migrations/0251_loyalty_points_watermark.sql': 1, // loyalty_sale_earning:<sale>
}

function keysAreDecided(carriesMark) {
  const repo = path.join(ROOT, '..')
  const stays = new Set(Object.values(STAYS).flat())
  const unspelled = {}
  for (const dir of ['cloudflare/src', 'cloudflare/migrations', 'ops/scripts']) {
    for (const name of fs.readdirSync(path.join(repo, dir), { recursive: true }).map((entry) => String(entry).split(path.sep).join('/')).filter((entry) => /\.(ts|sql|mjs|cjs)$/.test(entry))) {
      const file = `${dir}/${name}`
      const found = keysOf(fs.readFileSync(path.join(repo, file), 'utf8'))
      if (found.unspelled) unspelled[file] = found.unspelled
      for (const key of found.keys) {
        const travels = TRAVELS.some((entry) => (entry.endsWith(':') ? key.startsWith(entry) : key === entry))
        assert.ok(travels || stays.has(key), `${file} has the system_flags key ${key}: decide whether a backup carries it (TRAVELS here and MARKS_CARRIED in lib/backup.ts) or it stays (STAYS here).`)
      }
    }
  }
  assert.deepEqual(unspelled, UNSPELLED, 'a write of system_flags whose statement does not spell its key is new or gone: decide the key as above, then count it in UNSPELLED')
  for (const key of TRAVELS) assert.equal(carriesMark(key), true, `${key} travels`)
  for (const key of stays) assert.equal(carriesMark(key), false, `${key} stays`)
  // The finder itself: a lock a new trigger writes, and a lease under a new name.
  assert.deepEqual(keysOf("CREATE TRIGGER t AFTER UPDATE ON sales BEGIN INSERT INTO system_flags(key,value)\n VALUES ('price_change_lock', '1'); END;").keys, ['price_change_lock'])
  assert.deepEqual(keysOf("export const CORE_INVARIANTS_BUILD_FLAG_KEY = 'core_invariants_lease'\nconst sql = 'SELECT value FROM system_flags WHERE key=?'").keys, ['core_invariants_lease'])
  console.log('PASS every key of system_flags in the code travels or stays')
}

/** A file as somebody changed it by hand: the scanner reads any order of the parts. */
const edited = (bytes, change) => { const document = JSON.parse(bytes.toString('utf8')); change(document); return Buffer.from(JSON.stringify(document)) }

async function main() {
  const tool = await import(pathToFileURL(path.join(ROOT, '..', 'ops', 'scripts', 'ops-backup-load.mjs')).href)
  const routes = await bundleRoutes()
  const lib = routes.backupLib
  const entry = bundle("export { default } from './src/lib/backupLoad'").default
  const app = bundle(`
    export { getDb } from './src/lib/db'
    export { readCustomerPointsRaw } from './src/lib/saleCustomerAssignmentGuard'
    export { listProductDataGaps } from './src/lib/productDataGaps'
    export { parseReadSwitches } from './src/lib/readSwitches'
    export { applyMovementRevert } from './src/lib/stockRevert'
    export { carriesMark, restoreRunNeed } from './src/lib/backup'
    export { BackupDocumentScanner } from './src/lib/backupRestoreStream'`)

  const source = madeUpShop()
  const bytes = await backupBytes(lib, source)
  const withMore = edited(bytes, (document) => { if (document.marks) Object.assign(document.marks, {
    maintenance: '{"mode":"restore","token":"made-up"}', price_change_lock: 'made-up', business_dataset_generation: 'made-up', stock_transaction_permit: 'made-up', database_month: 'made-up', data_epoch: 'f'.repeat(32), 'loyalty_sale_earning:1:00': 'skipped' }) })
  // Six names more than the file was made with, so its number goes: an older file has none.
  const loaded = await load(tool, entry, edited(withMore, (document) => { delete document.summary.marks }))
  const newShop = loaded.db

  const [old, now] = [await answers(app, source), await answers(app, newShop)]
  assert.deepEqual(now, old, 'the new shop answers as the old one does')
  // The answers themselves, so that two equally wrong shops cannot pass.
  assert.deepEqual(old, { points: [7, 4], unproven: [5], switchesOn: ['ledger_keyset', 'list_walk'], takenBack: [old.takenBack[0], 'taken back'], planGrant: '{"plan":"made-up"}', boundary: '77' })
  assert.notEqual(old.takenBack[0], 'taken back', 'the old removal without a record is refused')
  console.log('PASS points, unproven costs, removals, switches, plan grant: the loaded shop answers as the old one')

  // The sales of customers 2 and 3, finished while points are off: each counts as it did.
  for (const db of [source, newShop]) for (const id of [3, 4, 5, 6]) { status(db, id, 'completed') }
  assert.deepEqual(await Promise.all([source, newShop].map((db) => app.readCustomerPointsRaw(app.getDb({ DB: d1Over(db) }), 3))), [20, 20])
  const accrual = (db) => all(db, 'SELECT id, loyalty_accrual FROM sales ORDER BY id').map((row) => `${row.id}:${row.loyalty_accrual}`)
  assert.deepEqual(accrual(newShop), accrual(source))
  assert.deepEqual(accrual(source), ['1:1', '2:1', '3:0', '4:1', '5:1', '6:1'])
  console.log('PASS each sale finished with points off earns as it did: none if made off, else still, also after not paid or cancelled')

  const inFile = Object.keys(JSON.parse(bytes.toString('utf8')).marks).sort()
  const names = inFile.filter((name) => !name.startsWith('loyalty_sale_earning:'))
  assert.deepEqual(names, TRAVELS.filter((name) => !name.endsWith(':')).sort(), 'the file holds these marks and no other')
  assert.equal(JSON.parse(bytes.toString('utf8')).summary.marks, inFile.length)
  assert.ok(loaded.said.includes(`the file carries ${inFile.length + 1} marks`) && loaded.said.includes(`and ${inFile.length - names.length + 1} marks of single sales`) && names.every((name) => loaded.said.includes(`carries the mark ${name}`)), loaded.said.join('\n'))
  assert.ok(!loaded.said.join('\n').includes('made-up') && !loaded.said.some((line) => line.includes('carries no marks')), 'names only')
  const after = flags(newShop)
  assert.deepEqual([after.maintenance, after.stock_transaction_permit, after.database_month, after.price_change_lock, after.business_dataset_generation], [undefined, undefined, undefined, undefined, undefined])
  assert.equal(after['loyalty_sale_earning:1:00'], 'skipped', 'a sale mark of the file is written')
  assert.notEqual(after.data_epoch, 'f'.repeat(32))
  console.log('PASS the job names the marks; nothing but the named marks is written from a file')

  const older = edited(bytes, (document) => { delete document.marks; delete document.summary.marks })
  const plain = await load(tool, entry, older)
  assert.ok(plain.said.includes('the file carries no marks: turn the read switches on again (task read-switch)'), plain.said.join('\n'))
  const safe = flags(plain.db)
  assert.deepEqual([safe.read_switches, safe.multilot_revert_watermark, safe.cost_zero_watermark], [undefined, undefined, '41'])
  console.log('PASS a file without marks loads as before and says what to do')

  const unread = JSON.parse((await backupBytes(lib, source, true)).toString('utf8'))
  assert.deepEqual([unread.marks, unread.summary.marks, unread.tables.sales.rows.length], [undefined, null, 6])
  // A value that cannot be written as text is like a page that cannot be read.
  const odd = openWorld()
  const oddDb = odd.env.DB
  odd.env.DB = { ...oddDb, prepare: (sql) => (/FROM system_flags WHERE key >/.test(sql) ? { bind: () => ({ all: async () => ({ results: [{ key: 'plan_grant', value: 1n }] }) }) } : oddDb.prepare(sql)) }
  const real = console.error
  console.error = () => {}
  try {
    const made = await lib.createCloudflareBackup(odd.env, 'manual')
    assert.deepEqual([made.status, made.summary.marks], ['finalized', null])
  } finally { console.error = real }
  console.log('PASS marks that cannot be read do not lose the backup: it is written without the part')

  // The app's own restore into a shop: the marks there stay as they are.
  const world = openWorld({ planTier: 'paid' })
  world.exec("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('read_switches', 'then'), ('cost_zero_watermark', '1')")
  const set = await lib.createCloudflareBackup(world.env, 'manual')
  world.exec("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('read_switches', 'since'), ('cost_zero_watermark', '2'), ('plan_grant', 'since')")
  const answer = await world.request(routes.backups, 'POST', '/', { type: 'import-folder', sourceDir: set.key, currentPassword: PASSWORD, presentData: 'leave' })
  assert.equal(answer.status, 200, answer.text)
  const kept = flags(world.sqlite)
  assert.deepEqual([kept.read_switches, kept.cost_zero_watermark, kept.plan_grant], ['since', '2', 'since'])
  console.log('PASS the app\'s own restore leaves the marks alone')

  // A set of a few tables carries no marks and no number.
  const few = openWorld()
  const section = await lib.createSectionBackup(few.env, ['products'])
  const part = JSON.parse(await new Response((await few.env.ASSETS.get(section.key)).body).text())
  assert.deepEqual([Object.keys(marksIn(part)), 'marks' in part, 'marks' in part.summary], [[], false, false])
  console.log('PASS a backup of a few tables carries no marks')

  // The estimate before a restore counts the pages of a whole set's marks: one, and one for each 500 sales.
  const calls = (names) => app.restoreRunNeed({ PLAN_TIER: 'paid' }, new Map(names.map((name) => [name, name === 'sales' ? 1000 : 0]))).serviceCalls
  assert.equal(calls(['settings', 'users', 'sales']) - calls(['settings', 'other', 'sales']), 3)
  console.log('PASS the estimate before a restore counts the pages of the marks')

  await manyMarks(lib, app, (file, refused) => load(tool, entry, file, false, refused))

  assert.deepEqual(Object.keys(flags(migrated())).filter((key) => app.carriesMark(key)).sort(),
    ['cost_zero_watermark', 'loyalty_points_reset', 'multilot_revert_watermark', 'stock_schema_receipt_boundary'])
  keysAreDecided(app.carriesMark)
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
