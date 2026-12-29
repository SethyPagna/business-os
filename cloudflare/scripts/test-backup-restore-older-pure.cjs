// A backup taken before a later migration added a table must still restore: the table did not exist then, so the restore
// empties it and says how many rows that removes. A table that did exist and is missing from the set still refuses.
//
// Real migrations on SQLite: the set is taken from a database stopped at an earlier migration, the database is then migrated
// to the latest one, and the set is restored into it with foreign keys and triggers on.
//
// Run: node scripts/test-backup-restore-older-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Database = require('better-sqlite3')
// These fixtures hold R2 bodies as strings, so the writer runs in its plain (non-gzip) form.
globalThis.CompressionStream = undefined
const { sqliteD1Call } = require('./harness/sqlite_d1_bindings.cjs')

function fixturePrefix(name, boundary, expose) {
  const source = fs.readFileSync(path.join(__dirname, name), 'utf8')
  const end = source.indexOf(boundary)
  assert.ok(end > 0, `fixture boundary: ${name}`)
  return new Function('require', '__dirname', source.slice(0, end) + '\nreturn ' + expose)(require, __dirname)
}
const { backup, makeFakeR2, makeFakeKV, restoreOwned } = fixturePrefix('test-backup-pure.cjs', 'let passed = 0', '{backup:backupModuleObj.exports,makeFakeR2,makeFakeKV,restoreOwned}')

const MIGRATIONS = path.join(__dirname, '..', 'migrations')
const files = fs.readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()
const sqlOf = (name) => fs.readFileSync(path.join(MIGRATIONS, name), 'utf8')
const numberOf = (name) => Number(name.slice(0, 4))

function migrate(sql, names) {
  sql.pragma('foreign_keys = OFF')
  for (const name of names) {
    sql.exec(sqlOf(name))
    sql.prepare('INSERT INTO d1_migrations(name) VALUES(?)').run(name)
  }
  sql.pragma('foreign_keys = ON')
}

function binding(sql) {
  function statement(text, params = []) {
    return {
      text, params, bind: (...values) => statement(text, values),
      async first() { return sqliteD1Call(sql.prepare(text), 'get', params) || null },
      async all() { return { results: sqliteD1Call(sql.prepare(text), 'all', params) } },
      async run() { const r = sqliteD1Call(sql.prepare(text), 'run', params); return { success: true, meta: { changes: r.changes } } },
    }
  }
  return { prepare: (text) => statement(text), async batch(items) {
    return sql.transaction(() => items.map((item) => {
      const prepared = sql.prepare(item.text)
      if (prepared.reader) return { success: true, results: sqliteD1Call(prepared, 'all', item.params) }
      const r = sqliteD1Call(prepared, 'run', item.params)
      return { success: true, meta: { changes: r.changes } }
    }))()
  } }
}

// Rows are written the way the app writes stock: under the transaction permit.
function permitted(sql, text) {
  sql.exec("INSERT INTO system_flags(key,value,updated_at) SELECT 'stock_transaction_permit',value,CURRENT_TIMESTAMP FROM system_flags WHERE key='stock_schema_epoch'")
  sql.exec(text)
  sql.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
}

const rows = (sql, table) => sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
const count = (sql, table) => sql.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n

const SEED_EARLIER = `
  INSERT INTO settings(key,value) VALUES('business_name','At backup time');
  INSERT INTO users(id,username,name,password) VALUES(1,'fixture-user','Fixture','unused');
  INSERT INTO branches(id,name) VALUES(1,'Main');
  INSERT INTO products(id,name) VALUES(1,'Fixture product');
  INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,scope_json,started_at,updated_at)
    VALUES('count-1',1,1,1,'Count','{}','2026-10-01','2026-10-01');
  INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_json) VALUES('count-1',1,1,'{}','{}');
  INSERT INTO user_aliases(user_id,alias) VALUES(1,'Old till name');
  INSERT INTO product_cost_entries(product_id,cost_usd,source,created_at) VALUES(1,4.5,'manual','2026-01-01 08:00:00');
  INSERT INTO portal_accounts(membership_id,name,phone,password_hash) VALUES('LC-1','Fixture member','000000001','fixture-hash');
`
const SEED_LATER = `
  INSERT INTO inventory_check_approvals(session_id,branch_id,lines,submitted_by,submitted_at) VALUES('count-1',1,1,1,'2026-12-01');
  INSERT INTO inventory_check_lot_lines(session_id,product_id,branch_id,batch_id,scope,counted_quantity,seen_source,created_at)
    VALUES('count-1',1,1,0,'branch',3,'screen','2026-12-01');
  INSERT INTO fee_types(name,name_key) VALUES('Transport','transport'),('Rent','rent');
  UPDATE settings SET value='Changed since' WHERE key='business_name';
  INSERT INTO users(id,username,name,password) VALUES(2,'later-user','Later','unused');
  INSERT INTO user_aliases(user_id,alias) VALUES(2,'Later till name');
  INSERT INTO product_cost_entries(product_id,cost_usd,source,created_at) VALUES(1,9,'manual','2099-01-01 08:00:00');
  INSERT INTO portal_accounts(name,phone) VALUES('Later member','000000002');
`
// Backed up only since these were added to the list: a set made before that does not hold them.
const ADDED_LATER = ['user_aliases', 'product_cost_entries', 'portal_accounts']
const madeBefore = (env, key) => variant(env, key, 'made-before', (document) => { for (const table of ADDED_LATER) delete document.tables[table] })
const aliases = (sql) => sql.prepare('SELECT user_id,alias FROM user_aliases ORDER BY id').all()
const costs = (sql) => sql.prepare('SELECT cost_usd FROM product_cost_entries ORDER BY id').all().map((row) => row.cost_usd)
const stash = (sql) => sql.prepare("SELECT COUNT(*) n FROM system_flags WHERE key='restore_kept_user_aliases'").get().n
// The migration the older sets are stamped with: before 0286 (approvals), 0292 (expense choices) and 0294 (counted lots).
const EARLIER = 285
const NEWER_TABLES = ['inventory_check_approvals', 'inventory_check_lot_lines', 'fee_types', 'fee_labels']

async function world() {
  const sql = new Database(':memory:')
  sql.exec('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)')
  migrate(sql, files.filter((name) => numberOf(name) <= EARLIER))
  permitted(sql, SEED_EARLIER)
  const env = { DB: binding(sql), ASSETS: makeFakeR2(), CACHE: makeFakeKV() }
  // Each set gets its own name at once: names are made from whole seconds, and on a fast machine the next set would take this one's.
  const full = 'backups/cloudflare/full.json'
  await env.ASSETS.put(full, env.ASSETS._store.get((await backup.createCloudflareBackup(env, 'manual')).key).body)
  const sections = {}
  for (const [name, tables] of [['counts', ['inventory_check_sessions', 'inventory_check_items', 'inventory_check_events']], ['settings', ['settings']]]) {
    sections[name] = `backups/cloudflare/section-${name}.json`
    const created = await backup.createSectionBackup(env, tables)
    await env.ASSETS.put(sections[name], env.ASSETS._store.get(created.key).body)
  }
  migrate(sql, files.filter((name) => numberOf(name) > EARLIER))
  permitted(sql, SEED_LATER)
  return { sql, env, full, sections }
}

// The same set, edited, under a new name.
async function variant(env, key, label, edit) {
  const document = JSON.parse(env.ASSETS._store.get(key).body)
  edit(document)
  document.summary.tableCount = Object.keys(document.tables).length
  document.summary.rowCount = Object.values(document.tables).reduce((total, table) => total + table.rows.length, 0)
  const name = `backups/cloudflare/${label}.json`
  await env.ASSETS.put(name, JSON.stringify(document))
  return name
}

const listed = (result) => Object.fromEntries((result.removedRows || []).map((entry) => [entry.table, entry.rows]))
const EXPECTED_REMOVED = { inventory_check_approvals: 1, inventory_check_lot_lines: 1, fee_types: 2 }

let failures = 0
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`) } catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack || error}`) }
}

async function main() {
  await check('the list of when each backed-up table was created matches the migrations', () => {
    const db = new Database(':memory:')
    db.pragma('foreign_keys = OFF')
    const born = {}
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'")
    for (const name of files) {
      db.exec(sqlOf(name))
      const present = new Set(tables.all().map((row) => row.name))
      for (const table of backup.BACKUP_TABLES) if (!(table in born) && present.has(table)) born[table] = numberOf(name)
    }
    assert.deepEqual(backup.BACKUP_TABLE_BORN, born)
  })

  await check('the dry run of an older set says it can be restored and counts what that removes', async () => {
    const { sql, env, full } = await world()
    const before = count(sql, 'fee_types')
    const validation = await backup.validateCloudflareBackup(env, full)
    assert.equal(validation.restoreError, undefined)
    assert.equal(validation.restorable, true)
    assert.deepEqual(listed(validation), EXPECTED_REMOVED)
    assert.match(validation.removedRowsMessage, /restoring it removes:.*2 expense types/)
    assert.equal(count(sql, 'fee_types'), before, 'a dry run changes nothing')
    sql.close()
  })

  await check('the older full set restores: newer tables are emptied and listed, everything else is as at backup time', async () => {
    const { sql, env, full } = await world()
    const saved = JSON.parse(env.ASSETS._store.get(full).body).tables
    const result = await restoreOwned(env, full)
    for (const table of NEWER_TABLES) assert.equal(count(sql, table), 0, table)
    assert.deepEqual(listed(result), EXPECTED_REMOVED)
    assert.match(result.removedRowsMessage, /the restore removed:.*1 count approvals/)
    for (const table of NEWER_TABLES) assert.ok(!result.tablesNotInBackup?.includes(table), `${table} is not left as it was`)
    for (const table of ['settings', 'branches', 'inventory_check_sessions', 'inventory_check_items']) {
      const columns = saved[table].columns
      assert.deepEqual(rows(sql, table).map((row) => Object.fromEntries(columns.map((column) => [column, row[column]]))), saved[table].rows, table)
    }
    assert.deepEqual(sql.pragma('foreign_key_check'), [])
    sql.close()
  })

  await check('a section restore empties only the newer tables that hang on what it restores', async () => {
    const { sql, env, sections } = await world()
    const result = await restoreOwned(env, sections.counts)
    assert.deepEqual(listed(result), { inventory_check_approvals: 1, inventory_check_lot_lines: 1 })
    assert.equal(count(sql, 'fee_types'), 2)
    assert.deepEqual(sql.pragma('foreign_key_check'), [])
    const settings = await restoreOwned(env, sections.settings)
    assert.equal(settings.removedRows, undefined)
    assert.equal(count(sql, 'fee_types'), 2)
    sql.close()
  })

  await check('a set with no schema stamp, and a set missing a table that existed then, still refuse and change nothing', async () => {
    const { sql, env, full } = await world()
    const unstamped = await variant(env, full, 'unstamped', (document) => { delete document.summary.schemaMigration })
    const holed = await variant(env, full, 'holed', (document) => { delete document.tables.inventory_check_items })
    for (const [key, table] of [[unstamped, 'inventory_check_approvals'], [holed, 'inventory_check_items']]) {
      const before = ['settings', 'inventory_check_items', ...NEWER_TABLES].map((name) => count(sql, name))
      const validation = await backup.validateCloudflareBackup(env, key)
      assert.equal(validation.restorable, false)
      assert.ok(validation.restoreError.includes(table), validation.restoreError)
      assert.equal(validation.removedRows, undefined, 'nothing is removed by a set that cannot be restored')
      await assert.rejects(restoreOwned(env, key), /missing dependency tables/)
      assert.deepEqual(['settings', 'inventory_check_items', ...NEWER_TABLES].map((name) => count(sql, name)), before)
      assert.equal(sql.prepare("SELECT value FROM settings WHERE key='business_name'").get().value, 'Changed since')
    }
    sql.close()
  })

  await check('typed cost prices, website accounts and old cashier names are in the backup and come back with it', async () => {
    const { sql, env, full, sections } = await world()
    const saved = JSON.parse(env.ASSETS._store.get(full).body).tables
    for (const table of ADDED_LATER) assert.equal(saved[table]?.rows.length, 1, table)
    await restoreOwned(env, full)
    assert.deepEqual(aliases(sql), [{ user_id: 1, alias: 'Old till name' }])
    assert.deepEqual(costs(sql), [4.5])
    assert.deepEqual(sql.prepare('SELECT name,password_hash FROM portal_accounts').all(), [{ name: 'Fixture member', password_hash: 'fixture-hash' }])
    assert.ok(sections)
    const products = await backup.createSectionBackup(env, ['products'])
    assert.ok(JSON.parse(env.ASSETS._store.get(products.key).body).tables.product_cost_entries, 'a set with products holds their typed costs')
    sql.close()
  })

  await check('a set made before them: newer typed costs go, names of users still there stay, the rest is listed', async () => {
    const { sql, env, full } = await world()
    const key = await madeBefore(env, full)
    const expected = { ...EXPECTED_REMOVED, product_cost_entries: 1, user_aliases: 1 }
    const validation = await backup.validateCloudflareBackup(env, key)
    assert.equal(validation.restorable, true, validation.restoreError)
    assert.deepEqual(listed(validation), expected)
    const result = await restoreOwned(env, key)
    assert.deepEqual(listed(result), expected)
    assert.match(result.removedRowsMessage, /1 typed cost prices/)
    assert.deepEqual(costs(sql), [4.5])
    assert.deepEqual(aliases(sql), [{ user_id: 1, alias: 'Old till name' }])
    assert.equal(count(sql, 'portal_accounts'), 2, 'website accounts such a set never held are left as they are')
    assert.equal(stash(sql), 0)
    assert.deepEqual(sql.pragma('foreign_key_check'), [])
    sql.close()
  })

  await check('a restore stopped after the users were deleted still puts the cashier names back when run again', async () => {
    const { sql, env, full } = await world()
    const key = await madeBefore(env, full)
    await assert.rejects(restoreOwned(env, key, async (progress) => { if (progress.table === 'branches') throw new Error('stopped here') }), /stopped here/)
    assert.deepEqual(aliases(sql), [], 'the delete of the users took the names with it')
    await restoreOwned(env, key)
    assert.deepEqual(aliases(sql), [{ user_id: 1, alias: 'Old till name' }])
    assert.equal(stash(sql), 0)
    sql.close()
  })

  await check('a stopped restore finished with a set that holds the names leaves nothing kept for a later one', async () => {
    const { sql, env, full } = await world()
    const key = await madeBefore(env, full)
    await assert.rejects(restoreOwned(env, key, async (progress) => { if (progress.table === 'branches') throw new Error('stopped here') }), /stopped here/)
    assert.equal(stash(sql), 1)
    await restoreOwned(env, full)
    assert.deepEqual([aliases(sql), stash(sql)], [[{ user_id: 1, alias: 'Old till name' }], 0])
    sql.close()
  })

  if (failures) { console.error(`${failures} check(s) failed`); process.exit(1) }
  console.log('test-backup-restore-older-pure.cjs: all checks passed')
}
main().catch((error) => { console.error(error); process.exit(1) })
