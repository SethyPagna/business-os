'use strict'
// The check of a backup (dry run) and the restore give the same answer, with the same words, for every reason the Worker has. Each reason is brought about
// here through the real routes; a new RESTORE_*_CODE without a case turns this red. Nothing may be made, held or changed by a refusal, and what the
// restore refuses must not have been called restorable before.
// Run (from cloudflare/): node scripts/test-restore-refusals-agree-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { bundleRoutes, openWorld, PASSWORD } = require('./harness/restore_world.cjs')

/** Known only while the restore runs, so no check before it can say them. */
const ONLY_WHILE_IT_RUNS = {
  restore_backup_failed: 'the store refused the backup of the present data (test-restore-saves-present-data-pure.cjs)',
  restore_data_changed: 'somebody saved between that backup and the delete (test-restore-saves-present-data-pure.cjs)',
}
/** Said only by the load into an empty database: the page leaves a set's marks alone. */
const ONLY_THE_LOAD = {
  restore_marks_differ: 'a part of the marks is lost or unreadable (test-backup-load-marks-pure.cjs)',
}
const FOLDER = 'backups/cloudflare/'

async function main() {
  const routes = await bundleRoutes(), lib = routes.backupLib
  const world = openWorld()
  world.exec("INSERT INTO suppliers(id,name) VALUES(701,'Supplier A')", "INSERT INTO customers(id,name) VALUES(801,'Customer A')", "INSERT INTO products(id,name,stock_quantity) VALUES(501,'Soap',0),(502,'Cream',0)",
    "INSERT INTO sales(id,receipt_number,total_usd,sale_status) VALUES(1,'R-1',5,'completed')")
  const tables = lib.BACKUP_TABLES.filter((table) => world.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
  const good = await lib.createCloudflareBackup(world.env, 'manual'), text = world.env.ASSETS._text(good.key), whole = () => JSON.parse(text)
  await new Promise((resolve) => setTimeout(resolve, 1100)) // two sets of one second share a name
  const section = await lib.createSectionBackup(world.env, ['customers'], 'manual')
  let made = 0
  const put = (document) => {
    const key = `${FOLDER}business-os-cloudflare-case-${made += 1}.json`
    world.env.ASSETS._set(key, typeof document === 'string' ? document : JSON.stringify(document), { customMetadata: { format: 'business-os-cloudflare-backup' } })
    return key
  }
  const recount = (set) => { set.summary.tableCount = Object.keys(set.tables).length; set.summary.rowCount = Object.values(set.tables).reduce((sum, table) => sum + table.rows.length, 0); return set }
  const changed = (change) => { const set = whole(); change(set); return put(recount(set)) }
  const halfRestored = (patch = {}) => ({ mode: 'restore', token: 'stopped', phase: 'failed', backupKey: good.key, startedBy: 'admin', startedAt: '2026-09-21T00:00:00Z', updatedAt: '2026-09-21T00:00:00Z', ...patch })
  const running = () => halfRestored({ phase: 'inserting', updatedAt: new Date().toISOString() })
  const openWork = async (sql, gone) => { world.exec(sql); return { key: good.key, after: () => world.exec(gone) } }

  // reason -> ways to bring it about: a set, or { key, hold, after }
  const CASES = {
    restore_not_found: { 'no such file': () => `${FOLDER}business-os-cloudflare-20200101-000000Z.json` },
    restore_unreadable: {
      'cut in the middle': () => put(text.slice(0, Math.floor(text.length * 0.6))),
      'fewer rows than it says': () => { const set = whole(); set.tables.customers.rows.pop(); return put(set) },
      'another kind of file': () => put('{"hello":1}'),
      'a child table before its parent': () => changed((set) => {
        const name = tables.find((table) => world.sqlite.prepare(`SELECT "table" AS parent FROM pragma_foreign_key_list('${table}')`).all().some(({ parent }) => parent !== table && tables.includes(parent)))
        const { [name]: child, ...rest } = set.tables
        set.tables = { [name]: child, ...rest }
      }),
      'stock before the switched-off product it belongs to': () => changed((set) => {
        Object.assign(set.tables.products.rows[0], { is_active: 0, stock_quantity: 0 })
        const { branch_stock: stock, ...rest } = set.tables
        stock.rows = [{ id: 1, product_id: set.tables.products.rows[0].id, branch_id: 1, quantity: 5 }]
        set.tables = { branch_stock: stock, ...rest }
      }),
      'a table twice': () => put(text.replace('"tables":{', '"tables":{"settings":{"columns":["key"],"rows":[]},')),
    },
    restore_newer_version: {
      'a later format': () => changed((set) => { set.formatVersion = 2 }),
      'a table this database does not know': () => changed((set) => { set.tables.table_of_tomorrow = { columns: ['id'], rows: [{ id: 1 }] } }),
      'a column this database does not know': () => changed((set) => { set.tables.customers.columns.push('of_tomorrow'); for (const row of set.tables.customers.rows) row.of_tomorrow = 1 }),
    },
    restore_parts_missing: { 'sales without their lines': () => changed((set) => { delete set.tables.sale_items }) },
    restore_rows_refused: { 'stock on a product that is switched off': () => changed((set) => { Object.assign(set.tables.products.rows[0], { is_active: 0, stock_quantity: 5 }) }) },
    restore_too_large: {
      'a set with too many rows': () => changed((set) => { set.tables.customers.rows = Array.from({ length: 20_001 }, (_, index) => ({ ...set.tables.customers.rows[0], id: index + 1 })) }),
      'a shop with too many rows': () => { world.pretendRows('customers', (id) => `INSERT INTO customers(id,name) VALUES(${id},'Last')`, 20_001); return { key: section.key, after: () => { world.stopPretending(); world.exec("INSERT INTO customers(id,name) VALUES(801,'Customer A')") } } },
    },
    restore_import_open: {
      'an import that waits': () => openWork("INSERT INTO import_jobs(id,type,status) VALUES('job-1','products','pending')", 'DELETE FROM import_jobs'),
      'an import whose lease still runs': () => openWork("INSERT INTO import_jobs(id,type,status,lease_token,lease_expires_at) VALUES('job-1','products','failed','held','2099-01-01T00:00:00.000Z')", 'DELETE FROM import_jobs'),
      'a bulk delete that waits': () => openWork("INSERT INTO bulk_delete_jobs(id,entity_type,status,reason,ids_json,total_count) VALUES('bulk-1','products','pending','old','[501]',1)", 'DELETE FROM bulk_delete_jobs'),
    },
    restore_still_running: { 'another restore runs': () => ({ key: good.key, hold: running() }) },
    restore_not_complete: { 'a section over a half-restored shop': () => ({ key: section.key, hold: halfRestored() }) },
  }

  const known = [...fs.readFileSync(path.join(__dirname, '..', 'src/lib/backup.ts'), 'utf8').matchAll(/export const RESTORE_\w+_CODE = '(\w+)'/g)].map((match) => match[1])
  assert.ok(known.length > 8)
  assert.deepEqual(known.filter((code) => !CASES[code] && !ONLY_WHILE_IT_RUNS[code] && !ONLY_THE_LOAD[code]), [], 'a reason without a case here')

  const packs = ['en', 'km'].map((lang) => JSON.parse(fs.readFileSync(path.join(__dirname, '../../frontend/src/lang', `${lang}.json`), 'utf8')))
  const ask = (sourceDir, extra) => world.request(routes.backups, 'POST', '/', { type: 'import-folder', sourceDir, currentPassword: PASSWORD, ...extra }, { limit: 1000 })
  /** What the answer says, whether it comes as a report about the set or as a refusal. */
  const said = (answer) => { const report = answer.body?.item?.result?.validation; return report ? [report.restorable, report.restoreErrorCode, report.restoreError] : [answer.status < 300, answer.body?.code, answer.body?.error] }
  let failed = 0, cases = 0
  for (const [code, ways] of Object.entries(CASES)) for (const [way, make] of Object.entries(ways)) {
    const given = await make(), { key, hold = null, after } = typeof given === 'string' ? { key: given } : given
    if (hold) world.setHold(hold)
    const before = world.fingerprint(tables), files = [...world.env.ASSETS._store.keys()].sort(), held = world.hold()
    try {
      const dry = said(await ask(key, { dryRun: true })), real = said(await ask(key))
      assert.deepEqual(dry, real, 'the check and the restore')
      assert.deepEqual(real.slice(0, 2), [false, code], String(real[2]).slice(0, 300))
      for (const pack of packs) assert.ok(pack[code], `the page has words for ${code}`)
      assert.ok(real[2].startsWith(packs[0][code]), `the words of the page: ${real[2]}`)
      assert.deepEqual(world.fingerprint(tables), before, 'no row changed')
      assert.deepEqual([...world.env.ASSETS._store.keys()].sort(), files, 'no backup made')
      assert.equal(world.hold(), held, 'no hold taken or changed')
      console.log(`PASS ${code}: ${way}`)
      cases += 1
    } catch (error) { failed += 1; console.error(`FAIL ${code}: ${way}\n${String(error?.stack || error).slice(0, 1500)}`) }
    if (hold) world.setHold(null)
    after?.()
  }
  // Control: the same shop, the good set, nothing in the way.
  assert.deepEqual(said(await ask(good.key, { dryRun: true })), [true, undefined, undefined])
  const done = await ask(good.key)
  assert.equal(done.status, 200, done.text.slice(0, 600))
  console.log(`${cases} ways to be refused: the check and the restore say the same`)
  if (failed) process.exitCode = 1
}
main().catch((error) => { console.error(String(error?.stack || error).slice(0, 4000)); process.exitCode = 1 })
