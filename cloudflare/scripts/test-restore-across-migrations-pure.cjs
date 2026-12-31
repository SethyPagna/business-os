'use strict'
// A backup lives longer than the database layout it was made on. This holds three promises:
//   older    a set made before an update is restored after it, and what the update did to the old rows is true again (lib/restoredRowChanges.ts)
//   newer    a set from a newer version is refused with its own sentence, before anything changes. The numbers of migrations do not say which is
//            newer: they are applied in the order the releases bring them (0343 after 0345), and a set names only the last one
//   whole    a file that ends early, or holds fewer rows than it was closed with, is refused before anything changes
// Every migration file of the folder from FIRST on is tried, so the next one is covered the day it arrives.
//
// Drives the REAL routes/backups.ts (harness/restore_world.cjs). RESTORE_WORLD_ROOT runs it on another checkout.
// Run: node scripts/test-restore-across-migrations-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { bundleRoutes, openWorld, migrationNames, MIGRATIONS, PASSWORD } = require('./harness/restore_world.cjs')

const FIRST = 337
// Up to here every database had them in the order of their numbers; later numbers are given to lanes and arrive in any order.
const IN_ORDER_UNTIL = 340

// Migrations from 0270 on that change stored rows of a backed-up table without being in RESTORED_ROW_CHANGES, and why that is right.
const NOT_REPEATED = {
  270: 'repeated by lib/permissionExtras.ts',
  310: 'gives two staff roles the Dashboard; a restored older set shows them without it and an administrator ticks it again',
  313: 'rounds costs to four decimals; the older figures differ by less than a hundredth of a cent',
  316: 'two notes on count approvals that were waiting that day',
  323: 'gives managers one right; an administrator ticks it again',
  335: 'numbers the count tasks; a trigger of the same migration numbers restored ones as they are inserted',
  336: 'accounts: repeated by assignRestoredAccountsOrganization in lib/backup.ts; count tasks: locked against changes',
}

// A migration that fills a column another one made: a database without the first has not had it either.
const NEEDS = { 350: 343 }
// A repeated change on a column it did not make is chosen by the number a set names, so no later migration may be given a lower number than these.
const BY_NUMBER = [350]

const number = (name) => Number(name.slice(0, 4))
const leftOut = (missing) => (name) => missing.includes(name) || missing.some((each) => number(each) === NEEDS[number(name)])
const code = (name) => fs.readFileSync(path.join(MIGRATIONS, name), 'utf8').replace(/--.*$/gm, '')
const flat = (text) => text.replace(/\s+/g, ' ').replace(/;\s*$/, '').trim()

const shop = [
  "INSERT INTO branches(id,name,is_active,is_default) VALUES(1,'Shop',1,1)",
  "INSERT INTO suppliers(id,name) VALUES(701,'Supplier A')",
  "INSERT INTO customers(id,name) VALUES(801,'Customer A')",
  "INSERT INTO customer_merge_map_0166(loser_id,keeper_id,cluster_key,loser_json) VALUES(799,801,'customer a|','{\"name\":\"Customer A\"}')",
  "INSERT INTO products(id,name,stock_quantity,expiry_date,discount_enabled) VALUES(501,'Soap',0,'31/12/2027',1),(502,'Cream',0,NULL,0)",
  "INSERT INTO roles(id,name,code,permissions) VALUES(31,'Manager','manager','{\"pos\":true}')",
  "INSERT INTO users(id,username,name,password,role_id) VALUES(32,'dara','Dara','x',31)",
  "INSERT INTO sales(id,receipt_number,legacy_receipt_number,branch_id,sale_status) VALUES(1,'A1','OLD-1',1,'completed'),(2,'A2','',1,'completed')",
  'INSERT INTO sale_items(id,sale_id,product_id,quantity) VALUES(1,1,501,2),(2,2,502,1)',
  'INSERT INTO returns(id,sale_id,total_refund_usd) VALUES(1,2,5)',
  `INSERT INTO inventory_movements(id,product_id,branch_id,movement_type,quantity,reason,reference_id) VALUES(1,502,1,'sale',1,'Sale',2),
    (2,501,1,'remove',1,'Broken bottle',NULL),(3,501,1,'remove',2,'lost on the way',NULL),(4,501,1,'remove',1,'counted again',NULL),(5,501,1,'remove',1,'a gift',NULL)`,
]
const damage = ["UPDATE customers SET name='Changed after the backup'", "INSERT INTO customers(id,name) VALUES(802,'Added after the backup')", 'DELETE FROM returns']

let failed = 0
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

async function main() {
  const { backups, backupLib: lib, rowChanges } = await bundleRoutes()
  const isBackupTable = new Set(lib.BACKUP_TABLES)
  const restore = (world, sourceDir, extra = {}) => world.request(backups, 'POST', '/', { type: 'import-folder', sourceDir, currentPassword: PASSWORD, ...extra })
  /**
   * Every row a backup holds. Left out: the restore's own history row, the time at which 0337 set its mark, and the revision counters (every restore
   * takes them back to the set's, and the triggers that raise them rest while it runs).
   */
  const rows = (world) => Object.fromEntries(lib.BACKUP_TABLES.filter((table) => table !== 'audit_logs' && world.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
    .map((table) => [table, world.sqlite.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all().map(({ stock_skipped_at, revision, ...row }) => row)]))
  const names = migrationNames()

  /** A shop that had not had `missing` makes a backup, gets them in this order, is damaged and restored: it must be the shop the migrations made. */
  const acrossUpdate = async (missing) => {
    const world = openWorld({ leaveOut: leftOut(missing) })
    world.exec(...shop)
    const set = await lib.createCloudflareBackup(world.env, 'manual')
    for (const name of names.filter(leftOut(missing))) world.migrate(name)
    const updated = rows(world)
    world.exec(...damage)
    assert.notDeepEqual(rows(world), updated)
    const dry = await restore(world, set.key, { dryRun: true })
    assert.equal(dry.body?.item?.result?.validation?.restorable, true, dry.text)
    const answer = await restore(world, set.key)
    assert.equal(answer.status, 200, answer.text)
    assert.equal(world.hold(), null)
    assert.deepEqual(rows(world), updated)
    return world
  }

  const recent = names.filter((name) => number(name) >= FIRST)
  for (const [index, name] of recent.entries()) {
    await check(`a set from before ${name.slice(0, 4)} is restored after it and everything later`, () => acrossUpdate(recent.slice(index)))
    if (number(name) > IN_ORDER_UNTIL) await check(`a set that has everything but ${name.slice(0, 4)} is restored after it`, () => acrossUpdate([name]))
  }

  await check('the last migration applied has a lower number than the one the set names: still the same shop, not a newer one', async () => {
    const last = recent.find((name) => number(name) === IN_ORDER_UNTIL)
    await acrossUpdate([last])
  })

  await check('the update to old sales really was at stake: an old sale without its mark would give stock back on a cancel', async () => {
    const world = await acrossUpdate(recent)
    assert.deepEqual(world.sqlite.prepare('SELECT id, stock_skipped AS s FROM sales ORDER BY id').all().map((row) => ({ ...row })), [{ id: 1, s: 1 }, { id: 2, s: 0 }])
  })

  const full = openWorld()
  full.exec(...shop)
  const set = await lib.createCloudflareBackup(full.env, 'manual')
  const text = full.env.ASSETS._text(set.key)
  const document = () => JSON.parse(text)
  const META = { customMetadata: { format: 'business-os-cloudflare-backup' } }
  let serial = 0
  const refusedWith = async (world, content, expected, words) => {
    const key = `backups/cloudflare/business-os-cloudflare-test-${serial += 1}.json`
    world.env.ASSETS._set(key, typeof content === 'string' ? content : JSON.stringify(content), META)
    const before = rows(world)
    const answer = await restore(world, key)
    assert.deepEqual(rows(world), before, 'nothing was changed')
    assert.equal(world.hold(), null, 'and the shop is not locked')
    assert.equal(answer.status, 409, answer.text)
    assert.deepEqual([answer.body.code, answer.body.error], [expected, words])
    return key
  }

  await check('control: the document of these cases is restorable as it is', async () => {
    const key = 'backups/cloudflare/business-os-cloudflare-test-control.json'
    full.env.ASSETS._set(key, text, META)
    const answer = await restore(full, key)
    assert.equal(answer.status, 200, answer.text)
  })

  await check('a set from before sets named their last update is an old one: restored, and the update to old sales repeated', async () => {
    const unnamed = document(); delete unnamed.summary.schemaMigration
    unnamed.tables.sales.rows.forEach((sale) => { sale.stock_skipped = 0 })
    const key = 'backups/cloudflare/business-os-cloudflare-test-unnamed.json'
    full.env.ASSETS._set(key, JSON.stringify(unnamed), META)
    const answer = await restore(full, key)
    assert.equal(answer.status, 200, answer.text)
    assert.deepEqual(full.sqlite.prepare('SELECT id, stock_skipped AS s FROM sales ORDER BY id').all().map((row) => ({ ...row })), [{ id: 1, s: 1 }, { id: 2, s: 0 }])
  })

  await check('a set from before a table joined the backups is restored; the rows of that table stay as they are, and the answer names it', async () => {
    const older = document()
    older.summary.tableCount -= 1
    older.summary.rowCount -= older.tables.customer_merge_map_0166.rows.length
    delete older.tables.customer_merge_map_0166
    const key = 'backups/cloudflare/business-os-cloudflare-test-before-the-table.json'
    full.env.ASSETS._set(key, JSON.stringify(older), META)
    full.exec("UPDATE customer_merge_map_0166 SET cluster_key='kept as it is now'", "UPDATE customers SET name='Changed after the backup'")
    const answer = await restore(full, key)
    assert.equal(answer.status, 200, answer.text)
    assert.deepEqual([full.sqlite.prepare('SELECT cluster_key AS k FROM customer_merge_map_0166').get().k, full.sqlite.prepare('SELECT name FROM customers').get().name], ['kept as it is now', 'Customer A'])
    assert.ok(JSON.stringify(answer.body).includes('"tablesNotInBackup":["customer_merge_map_0166"]'), answer.text)
  })

  await check('a set from a newer version is refused, by its number, a column or a table this database does not know, or its format', async () => {
    const numbered = document(); numbered.summary.schemaMigration = '9999_later.sql'
    const column = document(); column.tables.customers.columns.push('added_later')
    const table = document(); table.tables.added_later = { columns: ['id'], rows: [] }; table.summary.tableCount += 1
    const format = document(); format.formatVersion = 2
    for (const newer of [numbered, column, table, format]) await refusedWith(full, newer, 'restore_newer_version', lib.RESTORE_NEWER_TEXT)
    const key = await refusedWith(full, column, 'restore_newer_version', lib.RESTORE_NEWER_TEXT)
    const { validation } = (await restore(full, key, { dryRun: true })).body.item.result
    assert.deepEqual([validation.restorable, validation.restoreErrorCode], [false, 'restore_newer_version'], 'the dry run says the same')
  })

  await check('a database that has not had an update refuses the set of one that has, whatever the last number says', async () => {
    const adding = recent.filter((name) => number(name) > IN_ORDER_UNTIL && /ALTER TABLE\s+(\w+)\s+ADD COLUMN/i.test(code(name)) && isBackupTable.has(/ALTER TABLE\s+(\w+)\s+ADD COLUMN/i.exec(code(name))[1]))
    assert.ok(adding.length, 'at least one such update exists')
    for (const name of adding) {
      const behind = openWorld({ leaveOut: leftOut([name]) })
      behind.exec(...shop)
      await refusedWith(behind, text, 'restore_newer_version', lib.RESTORE_NEWER_TEXT)
    }
  })

  await check('a file that ends early, lost rows or a table, or is something else is refused', async () => {
    const fewer = document(); fewer.tables.inventory_movements.rows.pop()
    const without = document(); delete without.tables.customer_share_submissions
    const unsigned = document(); delete unsigned.summary
    for (const broken of [text.slice(0, text.length / 2), text.slice(0, -2), fewer, without, unsigned, {}, 'not a backup']) {
      await refusedWith(full, broken, 'restore_unreadable', lib.RESTORE_UNREADABLE_TEXT)
    }
  })

  const RESTORED_ROW_CHANGES = rowChanges?.RESTORED_ROW_CHANGES ?? []
  await check('what the restore repeats is the text of the migration', async () => {
    assert.ok(RESTORED_ROW_CHANGES.length)
    for (const { migration, sql } of RESTORED_ROW_CHANGES) {
      const name = names.find((each) => number(each) === migration)
      if (!name) { console.log(`     ${migration} is not in this folder yet; its text is compared when it arrives`); continue }
      assert.ok(flat(code(name)).includes(flat(sql)), name)
    }
  })

  await check('a migration that changes stored rows of a backed-up table is repeated by the restore or listed here with the reason', async () => {
    const repeated = new Map(RESTORED_ROW_CHANGES.map((change) => [change.migration, change]))
    const changing = names.filter((name) => number(name) >= 270).filter((name) => {
      const outsideTriggers = code(name).replace(/CREATE\s+TRIGGER[\s\S]*?\bEND\s*;/gi, '')
      return [...outsideTriggers.matchAll(/\b(?:UPDATE(?:\s+OR\s+\w+)?|(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO|DELETE\s+FROM)\s+["`]?(\w+)/gi)].some((match) => isBackupTable.has(match[1]))
    }).map(number)
    assert.deepEqual(changing.filter((each) => !repeated.has(each) && !NOT_REPEATED[each]), [])
    assert.deepEqual(Object.keys(NOT_REPEATED).map(Number).filter((each) => !changing.includes(each)), [], 'no reason is left over')
    for (const { migration, addsColumn } of repeated.values()) assert.ok(addsColumn || migration <= IN_ORDER_UNTIL || BY_NUMBER.includes(migration),`${migration}: only a column of its own tells whether a set has had it`)
  })

  await check('no column or table of a backup was ever removed, and none was added that an older row cannot fill', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = OFF')
    const columnsNow = () => new Map(db.prepare("SELECT m.name AS t, c.name AS c, c.\"notnull\" AS required, c.dflt_value AS filled, c.pk AS pk FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type='table'").all()
      .filter((row) => isBackupTable.has(row.t)).map((row) => [`${row.t}.${row.c}`, row]))
    let seen = new Map()
    for (const name of names) {
      db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'))
      const now = columnsNow()
      if (number(name) >= 240) {
        assert.deepEqual([...seen.keys()].filter((column) => !now.has(column)), [], `${name} removed something an older set still holds`)
        const tables = new Set([...seen.values()].map((row) => row.t))
        assert.deepEqual([...now].filter(([column, row]) => !seen.has(column) && tables.has(row.t) && row.required && row.filled === null && !row.pk).map(([column]) => column), [], `${name} needs a value older rows do not have`)
      }
      seen = now
    }
  })

  if (failed) process.exitCode = 1
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
