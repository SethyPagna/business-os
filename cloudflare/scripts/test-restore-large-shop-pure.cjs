'use strict'
// What does a restore do with a shop with years of sales? One run puts every row back, so its rows, its calls and the size of what one call carries all
// have a limit. Drives the real routes over every update, with a database that refuses the call past the limit and a value larger than D1 takes.
//   1. 400,000 rows in every table of the backup: the dry run and the restore refuse with the same sentence before a backup is made or a hold is taken;
//      a shop that holds as many refuses every reset, before a backup is made. No row is touched, nothing is locked.
//   2. A shop of nearly the largest size that is let in, with old sales, one of them edited later, and old returns: saved, damaged, restored, and every
//      table is equal, row by row, inside the calls that were counted before.
//   3. 800 rows of 10 KB of Khmer text, one row of 1.9 MB, a number of 17 digits and a NUL character come back as they were, and no value is over 2 MB.
// SHOP_ROWS=<json file, table -> rows>: other numbers for the first part. SAVED_BY=<cloudflare folder of another checkout>: that code makes the backup of
// the second part, before the updates it does not know are applied.
// Run (from cloudflare/): node scripts/test-restore-large-shop-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const HARNESS = require.resolve('./harness/restore_world.cjs')
const { bundleRoutes, openWorld, PASSWORD } = require(HARNESS)
const CALLS = 1_000
const MB = 1_000_000

/** The routes of the checkout that makes the backup, and whether it knows an update. */
async function savingSide() {
  const folder = process.env.SAVED_BY
  if (!folder) return null
  process.env.RESTORE_WORLD_ROOT = path.resolve(folder)
  delete require.cache[HARNESS]
  const routes = await require(HARNESS).bundleRoutes()
  delete process.env.RESTORE_WORLD_ROOT
  const known = new Set(fs.readdirSync(path.join(path.resolve(folder), 'migrations')))
  return { routes, knows: (name) => known.has(name) }
}

const upTo = (count) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${count})`
const at = (i) => `strftime('%Y-%m-%d %H:%M:%S', 1735700000 + (${i})*1800, 'unixepoch')`
const SALES = 1_400, OLD = 1_260, PRODUCTS = 500, LOTS = 800, CUSTOMERS = 600
const SHOP = [
  `${upTo(100)} INSERT INTO suppliers(id,name,created_at) SELECT i,'Supplier '||i,${at('i')} FROM n`,
  `${upTo(CUSTOMERS)} INSERT INTO customers(id,name,phone,created_at,updated_at) SELECT i,'អតិថិជន '||i,'0'||(10000000+i),${at('i')},${at('i')} FROM n`,
  `${upTo(PRODUCTS)} INSERT INTO products(id,name,barcode,brand,category,selling_price_usd,cost_price_usd,stock_quantity,created_at,updated_at) SELECT i,'សាប៊ូ Soap '||i,'885'||(1000000000+i),'Brand '||(i%90),'Care',4.5+i%7,2.1234+i%5,0,${at('i')},${at('i')} FROM n`,
  `${upTo(LOTS)} INSERT INTO product_batches(id,variant_product_id,batch_key,expiry_date,received_at,is_active,unit_cost_usd,received_quantity,created_at,updated_at) SELECT i,1+i%${PRODUCTS},'2027-0'||(1+i%9)||'-15#'||i,'2027-0'||(1+i%9)||'-15',${at('i')},1,2.1234,100,${at('i')},${at('i')} FROM n`,
  `${upTo(LOTS)} INSERT INTO branch_batch_stock(id,batch_id,branch_id,quantity,created_at,updated_at) SELECT i,i,1,i%40,${at('i')},${at('i')} FROM n`,
  `INSERT INTO branch_stock(product_id,branch_id,quantity) SELECT b.variant_product_id,1,SUM(s.quantity) FROM branch_batch_stock s JOIN product_batches b ON b.id=s.batch_id GROUP BY b.variant_product_id`,
  `UPDATE products SET stock_quantity=(SELECT COALESCE(SUM(quantity),0) FROM branch_stock WHERE product_id=products.id)`,
  // Old sales, then the ones with four decimals: calculated + rounding = total.
  `${upTo(SALES)} INSERT INTO sales(id,receipt_number,cashier_id,cashier_name,branch_id,branch_name,customer_id,subtotal_usd,total_usd,amount_paid_usd,payment_details,items,sale_status,created_at,updated_at,money_precision_version,calculated_total_usd,rounding_adjustment_usd)
    SELECT i,'R-'||printf('%06d',i),1,'Cashier',1,'Shop',CASE WHEN i%6=0 THEN 1+i%${CUSTOMERS} END,10+i%50,10+i%50,20,'{"cash_usd":20,"cash_khr":0}','[{"id":'||(1+i%${PRODUCTS})||',"qty":2}]','completed',${at('i')},${at('i')},
      i>${OLD},CASE WHEN i>${OLD} THEN ((10+i%50)*10000+4)/10000.0 END,CASE WHEN i>${OLD} THEN -0.0004 ELSE 0 END FROM n`,
  `${upTo(2 * SALES)} INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,applied_price_usd,cost_price_usd,total_usd,branch_id,batch_id,batch_label) SELECT i,(i+1)/2,1+i%${PRODUCTS},'សាប៊ូ Soap '||(1+i%${PRODUCTS}),1+i%3,4.5,2.1234,4.5*(1+i%3),1,1+i%${LOTS},'2027-05' FROM n`,
  `${upTo(2 * SALES)} INSERT INTO inventory_movements(id,product_id,product_name,branch_id,branch_name,movement_type,quantity,unit_cost_usd,total_cost_usd,reason,reference_id,user_id,user_name,created_at,batch_id) SELECT i,1+i%${PRODUCTS},'សាប៊ូ Soap '||(1+i%${PRODUCTS}),1,'Shop','sale',-(1+i%3),2.1234,-2.1234*(1+i%3),'Sale',(i+1)/2,1,'Cashier',${at('i/2')},1+i%${LOTS} FROM n`,
  `${upTo(3 * SALES)} INSERT INTO audit_logs(id,user_id,user_name,action,entity,entity_id,details,created_at) SELECT 1000+i,1,'Cashier','create','sale',i/3,'{"receipt":"R-'||i||'","lines":[{"name":"សាប៊ូ","qty":2,"price":4.5},{"name":"ក្រែម","qty":1,"price":9}],"note":"'||substr(hex(i*7919)||'${'0123456789abcdef'.repeat(12)}',1,200)||'"}',${at('i/3')} FROM n`,
  `${upTo(8)} INSERT INTO returns(id,return_number,sale_id,branch_id,branch_name,total_refund_usd,created_at,updated_at,money_precision_version,calculated_refund_usd,rounding_adjustment_usd) SELECT i,'RT-'||i,i*100,1,'Shop',4.5,${at('i*100')},${at('i*100')},i=8,CASE WHEN i=8 THEN 4.5 END,0 FROM n`,
  // The sale of the old kind that was edited later: an update may give it a calculated total, a new row may not have one.
  'UPDATE sales SET total_usd=12.34, calculated_total_usd=12.336, rounding_adjustment_usd=0.004 WHERE id=77',
]

const restoreIn = (world, backups, sourceDir, body = {}) => world.request(backups, 'POST', '/', { type: 'import-folder', sourceDir, currentPassword: PASSWORD, ...body }, { limit: CALLS })
const tablesOf = (world, lib) => lib.BACKUP_TABLES.filter((table) => world.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
const files = (world) => [...world.env.ASSETS._store.keys()].sort()

/** D1 refuses a value of more than 2 MB; SQLite takes a thousand times that. */
function refuseLongValues(world) {
  const prepare = world.env.DB.prepare, seen = { longest: 0 }
  world.env.DB.prepare = (sql) => {
    const statement = prepare(sql), bind = statement.bind
    statement.bind = (...values) => {
      for (const value of values) if (typeof value === 'string') { const bytes = Buffer.byteLength(value); seen.longest = Math.max(seen.longest, bytes); if (bytes > 2 * MB) throw new Error(`D1_ERROR: string or blob too big: ${bytes}`) }
      return bind(...values)
    }
    return statement
  }
  return seen
}

async function yearsOfSales({ backups, system, backupLib }) {
  const world = openWorld(), tables = tablesOf(world, backupLib)
  world.exec("INSERT INTO customers(id,name) VALUES(1,'A')", "INSERT INTO products(id,name,stock_quantity) VALUES(1,'Soap',0)")
  const given = process.env.SHOP_ROWS ? JSON.parse(fs.readFileSync(process.env.SHOP_ROWS, 'utf8')) : null
  const counts = Object.fromEntries(tables.map((table) => [table, given ? Number(given[table] ?? 0) : table === 'audit_logs' ? 400_000 - 2_000 * (tables.length - 1) : 2_000]))
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0)
  // Written by hand: a row with its number only is enough, since the size is known before the rows are asked about.
  const parts = [], columnOf = (table) => world.sqlite.prepare(`SELECT name FROM pragma_table_info('${table}') LIMIT 1`).get().name
  for (const table of tables) {
    const column = columnOf(table), rows = Array.from({ length: counts[table] }, (_, index) => `{"${column}":${index + 1}}`)
    parts.push(`"${table}":{"columns":["${column}"],"rows":[${rows.join(',')}]}`)
  }
  const set = 'backups/cloudflare/business-os-cloudflare-20261201-020000Z.json'
  world.env.ASSETS._set(set, `{"format":"business-os-cloudflare-backup","formatVersion":1,"createdAt":"2026-12-01T02:00:00.000Z","source":"d1","runtime":"cloudflare","tables":{${parts.join(',')}},"r2":{"assets":[],"copiedKeys":[]},"summary":{"tableCount":${tables.length},"rowCount":${total}}}`, { customMetadata: { format: 'business-os-cloudflare-backup' } })
  const before = world.fingerprint(tables), stored = files(world)
  const untouched = (what) => { assert.deepEqual(world.fingerprint(tables), before, `${what}: no row touched`); assert.deepEqual(files(world), stored, `${what}: no backup made`); assert.equal(world.hold(), null, `${what}: nothing locked`) }

  const dry = await restoreIn(world, backups, set, { dryRun: true }), said = dry.body?.item?.result?.validation
  assert.deepEqual([said?.restorable, said?.restoreErrorCode, said?.restoreError], [false, 'restore_too_large', backupLib.RESTORE_TOO_LARGE_TEXT], dry.text.slice(0, 400))
  untouched('dry run')
  const answer = await restoreIn(world, backups, set)
  assert.deepEqual([answer.status, answer.body?.code, answer.body?.error], [409, 'restore_too_large', backupLib.RESTORE_TOO_LARGE_TEXT], answer.text.slice(0, 400))
  untouched('restore')
  assert.ok(answer.calls < 20, `${answer.calls} calls`)

  // The same rows in the shop itself.
  const prepare = world.env.DB.prepare
  world.env.DB.prepare = (sql) => {
    const statement = prepare(sql), counted = /^SELECT COUNT\(\*\) AS (\w+) FROM "(\w+)"$/.exec(sql)
    if (counted && counted[2] in counts) statement._run = () => ({ success: true, results: [{ [counted[1]]: counts[counted[2]] }], meta: { changes: 0 } })
    return statement
  }
  const small = 'backups/cloudflare/business-os-cloudflare-20261201-030000Z.json'
  world.env.ASSETS._set(small, `{"format":"business-os-cloudflare-backup","formatVersion":1,"createdAt":"2026-12-01T03:00:00.000Z","source":"d1","runtime":"cloudflare","tables":{"audit_logs":{"columns":["id"],"rows":[]}},"r2":{"assets":[],"copiedKeys":[]},"summary":{"tableCount":1,"rowCount":0}}`, { customMetadata: { format: 'business-os-cloudflare-backup' } })
  stored.splice(0, stored.length, ...files(world))
  if (counts.audit_logs > 20_000) {
    const over = await restoreIn(world, backups, small)
    assert.equal(over.body?.code, 'restore_too_large', over.text.slice(0, 400))
    untouched('a small set over a shop of this size')
  }
  for (const [name, url, body] of [
    ['sales', '/reset-data', { mode: 'sales', confirm: 'RESET SALES' }], ['all data', '/reset-data', { mode: 'all', confirm: 'DELETE ALL DATA' }],
    ['products', '/reset-data', { mode: 'products', confirm: 'RESET PRODUCTS', includeSales: true, includeMovements: true }], ['factory', '/factory-reset', { confirm: 'FACTORY RESET' }],
  ]) {
    const reset = await world.request(system, 'POST', url, { ...body, acknowledged: true, currentPassword: PASSWORD }, { limit: CALLS })
    assert.deepEqual([reset.status, reset.body?.code, reset.body?.error], [409, 'reset_too_large', backupLib.RESET_TOO_LARGE_TEXT], `${name}: ${reset.text.slice(0, 400)}`)
    untouched(`${name} reset`)
  }
  console.log(`PASS ${total} rows in ${tables.length} tables${given ? ' (numbers given)' : ''}: dry run, restore and every reset refuse before anything is made, held or deleted`)
}

async function largestThatFits(routes) {
  const { backups, backupLib } = routes, saver = await savingSide(), save = saver?.routes.backupLib ?? backupLib
  const world = openWorld({ leaveOut: (name) => (saver ? !saver.knows(name) : false) })
  const later = saver ? fs.readdirSync(path.resolve(__dirname, '../migrations')).filter((name) => name.endsWith('.sql') && !saver.knows(name)).sort() : []
  const values = refuseLongValues(world)
  world.exec(...SHOP)
  const tables = tablesOf(world, backupLib), one = (sql) => world.sqlite.prepare(sql).get().n
  assert.equal(one('SELECT COUNT(*) AS n FROM sales WHERE money_precision_version=0'), OLD)
  assert.equal(one('SELECT COUNT(*) AS n FROM sales WHERE money_precision_version=0 AND calculated_total_usd IS NOT NULL'), 1)
  assert.equal(one('SELECT COUNT(*) AS n FROM returns WHERE money_precision_version=0'), 7)

  const set = await save.createCloudflareBackup(world.env, 'manual')
  for (const name of later) world.migrate(name)
  const before = world.fingerprint(tables), rows = tables.reduce((sum, table) => sum + world.count(table), 0)
  assert.ok(rows > 18_000 && rows < 20_000, `${rows} rows`)
  const dry = await restoreIn(world, backups, set.key, { dryRun: true })
  assert.equal(dry.body?.item?.result?.validation?.restorable, true, dry.text.slice(0, 600))
  world.exec('DELETE FROM sale_items WHERE id%3=0', "UPDATE sales SET notes='damaged' WHERE id%5=0", "UPDATE customers SET name='damaged' WHERE id<50", 'DELETE FROM audit_logs WHERE id%2=0')
  world.meter.batches = []
  const answer = await restoreIn(world, backups, set.key)
  assert.equal(answer.status, 200, answer.text.slice(0, 800))
  const largest = Math.max(...world.meter.batches.map((batch) => batch.length))
  world.meter.batches = null
  world.exec("DELETE FROM audit_logs WHERE action='restore'")
  assert.deepEqual(world.fingerprint(tables), before, 'every table, row by row')
  assert.equal(world.hold(), null)
  assert.equal(world.sqlite.prepare('PRAGMA foreign_key_check').all().length, 0)
  const need = backupLib.restoreRunNeed(world.env, new Map(tables.map((table) => [table, world.count(table)])))
  assert.ok(need.fits && answer.calls <= need.serviceCalls, `counted ${need.serviceCalls}, made ${answer.calls}`)
  assert.ok(largest <= 300, `${largest} statements in one transaction`)
  console.log(`PASS ${rows} rows${saver ? ', saved by the other code,' : ''} come back whole: ${answer.calls} calls, ${need.serviceCalls} counted; longest value ${(values.longest / MB).toFixed(2)} MB; at most ${largest} statements in one transaction`)
}

async function longTexts({ backups, backupLib }) {
  const world = openWorld(), tables = tablesOf(world, backupLib)
  const text = (letters) => 'ខ្មែរ"\n'.repeat(Math.ceil(letters / 7)).slice(0, letters)
  const insert = world.sqlite.prepare("INSERT INTO audit_logs(action,entity,entity_id,details,created_at) VALUES('update','setting',?,?,'2026-12-01 01:00:00')")
  for (let i = 0; i < 800; i += 1) insert.run(i, text(3_700)) // 10 KB
  insert.run(900, 'x'.repeat(1.9 * MB))
  insert.run(901, 'before\0after')
  world.sqlite.prepare("INSERT INTO suppliers(id,name,created_at) VALUES(1,?,'2026-12-01 01:00:00')").run('ក'.repeat(400_000))
  world.exec("INSERT INTO products(id,name,cost_price_usd,selling_price_usd) VALUES(1,'Soap',0.30000000000000004,1234567.8901234567)")
  refuseLongValues(world)
  const good = world.fingerprint(tables)
  const set = await backupLib.createCloudflareBackup(world.env, 'manual')
  world.exec("UPDATE audit_logs SET details='gone'")
  world.meter.batches = []
  const back = await restoreIn(world, backups, set.key)
  assert.equal(back.status, 200, back.text.slice(0, 800))
  world.exec("DELETE FROM audit_logs WHERE action='restore'")
  assert.deepEqual(world.fingerprint(tables), good, 'long texts, 17 digits and a NUL as they were')
  const cuts = world.meter.batches.filter((batch) => batch.some((sql) => sql.startsWith('INSERT INTO "audit_logs"'))).length
  assert.ok(cuts >= 2, `800 rows of 10 KB are cut by size (${cuts} transactions)`)
  console.log(`PASS 800 rows of 10 KB, a row of 1.9 MB and unusual values come back as they were (${cuts} transactions)`)
}

async function main() {
  const routes = await bundleRoutes()
  for (const part of [longTexts, largestThatFits, yearsOfSales]) await part(routes)
}
main().catch((error) => { console.error(String(error?.stack || error).slice(0, 4000)); process.exitCode = 1 })
