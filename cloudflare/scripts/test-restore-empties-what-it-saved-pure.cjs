'use strict'
// A restore empties tables, and the backup it makes first must hold every one of them: a table that is emptied and not saved is lost for good,
// with a file beside it that looks like the way back. Two places decide about it (what a restore empties, what that backup saves), so this test
// asks neither. It reads the DELETE statements the restore really sends, adds the rows that fall or lose their link with them (foreign keys),
// and compares that with the tables in the file that was written just before.
//
// Drives the REAL routes/backups.ts over every migration (harness/restore_world.cjs).
// Run: node scripts/test-restore-empties-what-it-saved-pure.cjs
const assert = require('node:assert/strict')
const { gunzipSync } = require('node:zlib')
const { bundleRoutes, openWorld, PASSWORD } = require('./harness/restore_world.cjs')

let failed = 0
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

// Emptied or touched on purpose without being saved. A new line here is a decision that these rows may be lost by a restore.
const NOT_SAVED = {
  stock_crossing_alerts: 'the log of low-stock messages already sent; an old line would swallow the first message after the restore',
}
const META = { customMetadata: { source: 'manual', scope: 'full', format: 'business-os-cloudflare-backup' } }

async function main() {
  const routes = await bundleRoutes()
  const { backups, backupLib, invariants } = routes
  const world = openWorld()
  world.exec("INSERT INTO suppliers(id,name) VALUES(701,'Supplier A')", "INSERT INTO customers(id,name) VALUES(801,'Customer A')", "INSERT INTO products(id,name,stock_quantity) VALUES(501,'Soap',0)")
  const present = new Set(world.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name))
  const document = (key) => {
    const { body } = world.env.ASSETS._store.get(key)
    return JSON.parse((body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body).toString('utf8'))
  }
  const links = [...present].filter((table) => !/^sqlite_|_fts/.test(table)).flatMap((table) => world.sqlite.prepare(`SELECT "table" AS parent, on_delete AS rule FROM pragma_foreign_key_list('${table}')`).all()
    .filter((link) => link.rule === 'CASCADE' || link.rule === 'SET NULL').map((link) => ({ table, ...link })))

  /** Everything that loses rows, or a link to a row, when these tables are emptied. */
  const withWhatFalls = (deleted) => {
    const touched = new Set(deleted)
    for (let size = -1; size !== touched.size;) {
      size = touched.size
      for (const link of links) if (touched.has(link.parent)) touched.add(link.table)
    }
    return touched
  }

  const compare = async (key) => {
    world.meter.batches = []
    const answer = await world.request(backups, 'POST', '/', { type: 'import-folder', sourceDir: key, currentPassword: PASSWORD })
    const batches = world.meter.batches
    world.meter.batches = null
    assert.equal(answer.status, 200, answer.text)
    // `DELETE FROM system_flags WHERE ...` belongs to the permit and the hold of the transaction itself.
    const deleted = batches.flat().map((sql) => /^\s*DELETE FROM "?(\w+)"?/.exec(sql)?.[1]).filter((table) => table && table !== 'system_flags')
    assert.ok(deleted.length, 'the deletes were seen')
    const emptied = [...withWhatFalls(deleted)].filter((table) => !(table in NOT_SAVED)).sort()
    const saved = Object.keys(document(answer.body.item.result.restore.presentBackup).tables).sort()
    assert.deepEqual({ 'emptied, not saved': emptied.filter((table) => !saved.includes(table)), 'saved, not emptied': saved.filter((table) => !emptied.includes(table)) },
      { 'emptied, not saved': [], 'saved, not emptied': [] })
    return emptied.length
  }

  await check('a whole set of today', async () => {
    assert.ok(await compare((await backupLib.createCloudflareBackup(world.env, 'manual')).key) >= backupLib.BACKUP_TABLES.filter((table) => present.has(table)).length)
  })

  /** A whole set as an earlier version made it: without these tables, and with `last` as the last update it had (left as it is when not given). */
  const setWithout = async (name, tables, last) => {
    const set = document((await backupLib.createCloudflareBackup(world.env, 'manual')).key)
    for (const table of tables) {
      assert.ok(set.tables[table], `${table} is in a set of today`)
      set.summary.tableCount -= 1
      set.summary.rowCount -= set.tables[table].rows.length
      delete set.tables[table]
    }
    if (last) set.summary.schemaMigration = world.sqlite.prepare('SELECT name FROM d1_migrations WHERE name LIKE ?').get(`${last}%`).name
    const key = `backups/cloudflare/business-os-cloudflare-test-${name}.json`
    world.env.ASSETS._set(key, JSON.stringify(set), META)
    return key
  }

  await check('a whole set from before four older tables joined the backups (every set made before release 46)', async () => {
    await compare(await setWithout('before-46', ['user_aliases', 'portal_accounts', 'product_cost_entries', 'customer_merge_map_0166']))
  })

  await check('a whole set from before the newer tables were created', async () => {
    // Born in 0271, 0286, 0292 and 0294.
    await compare(await setWithout('before-0271', ['sale_payment_events', 'inventory_check_approvals', 'fee_types', 'fee_labels', 'inventory_check_lot_lines'], '0270'))
  })

  for (const [name, tables] of [['sales', ['sales']], ['products', invariants.PRODUCTS_RESET_TABLES], ['expenses', ['fees', 'fee_operation_receipts']]]) {
    await check(`a set of a few tables (${name})`, async () => { await compare((await backupLib.createSectionBackup(world.env, tables, 'manual')).key) })
  }
}

main().catch((error) => { failed += 1; console.error(error) }).finally(() => { if (failed) process.exit(1) })
