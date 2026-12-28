'use strict'
// A restore that cannot finish must never start. One restore is one invocation: it deletes every row, then puts them back, and the platform
// ends an invocation at its call limit. A set with more rows than one run can put back used to leave the shop empty and locked.
//
// Drives the REAL routes/backups.ts over every migration with a database that counts calls and refuses the one past the limit
// (harness/restore_world.cjs). Control: the first check run on the code before the guard (RESTORE_WORLD_ROOT) ends with empty tables
// and a hold that stays on.
//
// Run: node scripts/test-restore-run-limit-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { bundleRoutes, openWorld, PASSWORD } = require('./harness/restore_world.cjs')

const PAID_LIMIT = 1000 // what planTier.ts counts with; the platform allows more by now, never less
const customerNumber = (id) => `INSERT INTO customers(id,name,phone) VALUES(${id},'Customer ${id}','0${10_000_000 + id}')`
const TOO_MANY = 120_000
const movements = (count) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${count}) INSERT INTO inventory_movements(id,product_id,product_name,movement_type,quantity,unit_cost_usd,created_at) SELECT i,501,'Soap '||i,'sale',-1,2.1234*i,'2026-12-01 01:00:00' FROM n`
const shop = [
  "INSERT INTO suppliers(id,name) VALUES(701,'Supplier A')",
  "INSERT INTO products(id,name,stock_quantity) VALUES(501,'Soap',0),(502,'Cream',0)",
  "INSERT INTO settings(key,value) VALUES('test_shop_name','A shop')",
]

let failed = 0
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100)) // two sets of one second share a name

async function main() {
  const routes = await bundleRoutes()
  const lib = routes.backupLib
  const restore = (world, sourceDir, limit, extra = {}) => world.request(routes.backups, 'POST', '/', { type: 'import-folder', sourceDir, currentPassword: PASSWORD, ...extra }, { limit })

  const world = openWorld()
  const tables = lib.BACKUP_TABLES.filter((table) => world.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
  world.exec(...shop)
  world.pretendRows('customers', customerNumber, TOO_MANY)
  const large = await lib.createCloudflareBackup(world.env, 'manual')
  world.stopPretending()

  await check('a set with more rows than one run can put back is refused: every row still there, no hold, a coded sentence', async () => {
    const before = world.fingerprint(tables)
    const answer = await restore(world, large.key, PAID_LIMIT)
    assert.deepEqual(world.fingerprint(tables), before, 'not one row was deleted or changed')
    assert.equal(world.hold(), null, 'and the shop is not locked')
    assert.equal(answer.status, 409, answer.text)
    assert.equal(answer.body.code, 'restore_too_large')
    assert.equal(answer.body.error, lib.RESTORE_TOO_LARGE_TEXT)
    assert.equal(answer.body.need.fits, false)
    assert.ok(answer.calls < 20, `the refusal itself is cheap (${answer.calls} calls)`)
  })

  await check('a small set into a shop with too much data is refused too: what is there now is saved and deleted in the same run', async () => {
    await nextSecond()
    const small = await lib.createSectionBackup(world.env, ['customers'], 'manual')
    world.pretendRows('customers', customerNumber, TOO_MANY)
    try {
      const before = world.fingerprint(tables)
      const answer = await restore(world, small.key, PAID_LIMIT)
      assert.equal(answer.body.code, 'restore_too_large', answer.text)
      assert.deepEqual([answer.body.need.rows < 10, answer.body.need.presentRows], [true, TOO_MANY])
      assert.deepEqual(world.fingerprint(tables), before)
      assert.equal(world.hold(), null)
      const dry = await restore(world, small.key, Infinity, { dryRun: true })
      assert.equal(dry.body.item.result.validation.restoreErrorCode, 'restore_too_large')
    } finally { world.stopPretending() }
  })

  await check('the check before a restore (dry run) says the same, and changes nothing', async () => {
    const answer = await restore(world, large.key, Infinity, { dryRun: true })
    assert.equal(answer.status, 200, answer.text)
    const { validation } = answer.body.item.result
    assert.equal(validation.restorable, false)
    assert.equal(validation.restoreErrorCode, 'restore_too_large')
  })

  await check('a copy staged from Google Drive (a document without its side file) goes through the same guard', async () => {
    const staged = `${lib.DRIVE_STAGED_BACKUP_PREFIX}abc123.json`
    world.env.ASSETS._set(staged, world.env.ASSETS._store.get(large.key).body, { customMetadata: { format: 'business-os-cloudflare-backup', source: 'google-drive-stage' } })
    const before = world.fingerprint(tables)
    const answer = await restore(world, staged, PAID_LIMIT)
    assert.equal(answer.body.code, 'restore_too_large', answer.text)
    assert.deepEqual(world.fingerprint(tables), before)
    assert.equal(world.hold(), null)
  })

  await check('the guard inside the restore itself stops a caller that did not ask first', async () => {
    const before = world.fingerprint(tables)
    const hold = await routes.maintenanceLib.beginMaintenance(world.env, { backupKey: large.key, startedBy: 'admin' })
    const progress = []
    await assert.rejects(lib.restoreCloudflareBackup(world.env, large.key, async (step) => { progress.push(step) }, hold.token), (error) => error.code === 'restore_too_large' && error.message === lib.RESTORE_TOO_LARGE_TEXT)
    assert.deepEqual(progress, [], 'refused before the first progress report, which is what tells the route that nothing was deleted')
    assert.deepEqual(world.fingerprint(tables), before)
    assert.equal(await routes.maintenanceLib.endMaintenance(world.env, hold.token), true)
  })

  await check('a file that names one table hundreds of times is refused before the first delete: each time costs calls that the count does not see', async () => {
    await nextSecond()
    const small = await lib.createSectionBackup(world.env, ['settings'], 'manual')
    const repeated = 'backups/cloudflare/business-os-cloudflare-repeated.json'
    world.env.ASSETS._set(repeated, world.env.ASSETS._text(small.key).replace('"tables":{', `"tables":{${'"settings":{"columns":["key"],"rows":[]},'.repeat(400)}`), { customMetadata: { format: 'business-os-cloudflare-backup' } })
    const before = world.fingerprint(tables)
    const answer = await restore(world, repeated, PAID_LIMIT)
    assert.match(answer.body.error, /a table appears twice/, answer.text)
    assert.deepEqual(world.fingerprint(tables), before)
    assert.equal(world.hold(), null)
    assert.equal((await restore(world, small.key, PAID_LIMIT)).status, 200, 'control: the same section, each table once, is restored')
  })

  // The largest set the guard lets through must finish inside the platform's limit, and give back exactly what was backed up.
  // Paid: 20,000 rows, the most that is deleted in one transaction. Free: the rows its database may write in a day, 32 for each row deleted and put back.
  for (const [planTier, limit] of [['paid', 20_000], ['free', 2_500]]) await check(`${planTier}: the largest set the guard lets through is restored completely, inside the limit and inside what was counted`, async () => {
    routes.planTier.__resetPlanTierCacheForTests()
    const small = openWorld({ planTier })
    small.exec(...shop)
    const rowsPerTable = new Map(tables.map((table) => [table, small.count(table)]))
    const fits = (count) => lib.restoreRunNeed(small.env, new Map([...rowsPerTable, ['inventory_movements', count]])).fits
    const largestRows = limit - [...rowsPerTable.values()].reduce((sum, count) => sum + count, 0)
    assert.deepEqual([fits(largestRows), fits(largestRows + 1)], [true, false])
    small.exec(movements(largestRows))
    const set = await lib.createCloudflareBackup(small.env, 'manual')
    const before = small.fingerprint(tables)
    small.exec('DELETE FROM inventory_movements WHERE id % 2 = 0',"UPDATE suppliers SET name='Changed after the backup' WHERE id=701", "INSERT INTO products(id,name,stock_quantity) VALUES(503,'Added after the backup',0)")
    assert.notDeepEqual(small.fingerprint(tables), before)
    const answer = await restore(small, set.key, PAID_LIMIT)
    assert.equal(answer.status, 200, answer.text)
    const after = small.fingerprint(tables)
    delete before.audit_logs; delete after.audit_logs // the restore writes its own row there
    assert.deepEqual(after, before)
    assert.equal(small.hold(), null)
    const need = lib.restoreRunNeed(small.env, new Map(tables.map((table) => [table, table === 'audit_logs' ? 0 : small.count(table)])))
    // The backup of the present data is part of the run. A table without rows needs one call less in it than counted, and the calls of the
    // file store are counted but not metered here.
    const empty = tables.filter((table) => small.count(table) === 0).length
    assert.ok(answer.calls <= need.serviceCalls, `counted ${need.serviceCalls}, made ${answer.calls}`)
    assert.ok(need.serviceCalls - answer.calls < 45 + empty, `and the count is not far off: ${need.serviceCalls}, made ${answer.calls}, ${empty} empty tables`)
    console.log(`     ${limit} rows: ${answer.calls} calls made, ${need.serviceCalls} counted; the restore alone ${need.databaseCalls} of ${need.allowedDatabaseCalls}`)
    routes.planTier.__resetPlanTierCacheForTests()
  })

  // In an empty shop nothing has to be deleted. When the restore stops, its own rows are here: the same set must not be too large then.
  for (const [planTier, setRows] of [['paid', 9_028], ['free', 2_500]]) await check(`${planTier}: ${setRows} rows into an empty shop, stopped near the end: running it again finishes it`, async () => {
    routes.planTier.__resetPlanTierCacheForTests()
    const source = openWorld({ planTier })
    source.exec(...shop)
    const others = tables.reduce((sum, table) => sum + source.count(table), 0)
    source.exec(movements(setRows - others))
    const set = await lib.createCloudflareBackup(source.env, 'manual')
    const good = source.fingerprint(tables)
    const empty = openWorld({ planTier })
    const bring = ({ key }) => { const file = source.env.ASSETS._store.get(key); empty.env.ASSETS._set(key, file.body, { customMetadata: file.customMetadata }) }
    bring(set)
    empty.meter.beforeCall = async (calls) => { if (empty.count('inventory_movements') >= setRows * 0.85) { empty.meter.limit = calls; empty.meter.beforeCall = null } } // the platform ends the run: no call after this one
    const stopped = await restore(empty, set.key, PAID_LIMIT)
    assert.equal(empty.meter.beforeCall, null, 'it came near the end')
    assert.notEqual(stopped.status, 200)
    const hold = JSON.parse(empty.hold())
    assert.deepEqual([hold.phase, empty.count('inventory_movements') < setRows - others], ['inserting', true])
    empty.setHold({ ...hold, updatedAt: new Date(Date.now() - 610_000).toISOString() })
    const again = await restore(empty, set.key, PAID_LIMIT)
    assert.equal(again.status, 200, again.text)
    assert.equal(empty.hold(), null)
    const after = empty.fingerprint(tables)
    delete good.audit_logs; delete after.audit_logs // the restore writes its own row there
    assert.deepEqual(after, good)
    if (planTier === 'free') {
      await nextSecond()
      source.exec(`INSERT INTO inventory_movements(id,product_id,product_name,movement_type,quantity,created_at) VALUES(900001,501,'One more','sale',-1,'2026-12-01 01:00:00')`)
      const larger = await lib.createCloudflareBackup(source.env, 'manual')
      const fresh = openWorld({ planTier })
      const file = source.env.ASSETS._store.get(larger.key)
      fresh.env.ASSETS._set(larger.key, file.body, { customMetadata: file.customMetadata })
      const refused = await restore(fresh, larger.key, PAID_LIMIT)
      assert.deepEqual([refused.body.code, fresh.hold(), fresh.count('inventory_movements')], ['restore_too_large', null, 0], 'one row more is not let in at all, instead of only the first time')
    }
    routes.planTier.__resetPlanTierCacheForTests()
  })

  await check('Free: a small set is refused where the shop has more rows than one run can put back; where it goes in, the backup made first can be put back', async () => {
    routes.planTier.__resetPlanTierCacheForTests()
    const free = openWorld({ planTier: 'free' })
    free.exec(...shop)
    const others = tables.reduce((sum, table) => sum + free.count(table), 0)
    const holds = (count) => free.exec('DELETE FROM inventory_movements', movements(count - others))
    const contents = () => { const rows = free.fingerprint(tables); delete rows.audit_logs; return rows } // the restore writes its own row there
    holds(1_000)
    const small = await lib.createCloudflareBackup(free.env, 'manual')
    const asSmall = contents()
    await nextSecond()
    holds(3_500) // with the set together less than two sets of 2,500, so only the larger of the two can refuse it
    const larger = contents()
    const refused = await restore(free, small.key, PAID_LIMIT)
    assert.deepEqual([refused.status, refused.body.code, free.hold()], [409, 'restore_too_large', null], refused.text)
    assert.deepEqual(contents(), larger)
    holds(2_400)
    const fitting = contents()
    const done = await restore(free, small.key, PAID_LIMIT)
    assert.equal(done.status, 200, done.text)
    assert.deepEqual(contents(), asSmall)
    await nextSecond()
    const back = await restore(free, done.body.item.result.restore.presentBackup, PAID_LIMIT)
    assert.equal(back.status, 200, back.text)
    assert.deepEqual(contents(), fitting)
    routes.planTier.__resetPlanTierCacheForTests()
  })

  await check('Free: a small shop is restored inside its 1,000 calls, a set that does not fit is refused from its last bytes alone', async () => {
    routes.planTier.__resetPlanTierCacheForTests()
    const free = openWorld({ planTier: 'free' })
    free.exec(...shop)
    const small = await lib.createCloudflareBackup(free.env, 'manual')
    const good = free.fingerprint(tables)
    free.exec("UPDATE suppliers SET name='Changed after the backup' WHERE id=701")
    const restored = await restore(free, small.key, 1000)
    assert.equal(restored.status, 200, restored.text)
    const after = free.fingerprint(tables)
    delete good.audit_logs; delete after.audit_logs // the restore writes its own row there
    assert.deepEqual(after, good)
    await nextSecond()
    free.pretendRows('customers', customerNumber, TOO_MANY)
    const large = await lib.createCloudflareBackup(free.env, 'manual')
    free.stopPretending()
    const before = free.fingerprint(tables)
    const gets = free.env.ASSETS._ops.gets.length
    const refused = await restore(free, large.key, 1000)
    assert.equal(refused.status, 409, refused.text)
    assert.equal(refused.body.code, 'restore_too_large')
    assert.equal(free.env.ASSETS._ops.gets.length - gets, 1, 'one storage read, the document was not parsed')
    assert.deepEqual(free.fingerprint(tables), before)
    assert.equal(free.hold(), null)
    // Each picture is a storage read and a write, and on Free they share the 1,000 calls with the database.
    const need = (pictures) => lib.restoreRunNeed(free.env, new Map(tables.map((table) => [table, 1])), pictures)
    const { serviceCalls } = need(0)
    const most = Math.floor((800 - serviceCalls) / 2)
    assert.ok(most > 50, `${most} pictures still fit beside ${serviceCalls} other calls`)
    assert.equal(need(most).fits, true)
    assert.equal(need(most + 1).fits, false)
    routes.planTier.__resetPlanTierCacheForTests()
  })

  await check('pictures count too: a set with more than one run can copy back is refused', async () => {
    const need = (pictures) => lib.restoreRunNeed(world.env, new Map([['settings', 1]]), pictures)
    assert.equal(need(2000).fits, true)
    assert.equal(need(2001).fits, false)
  })

  await check('the page keeps the request open as long as a run may take, and both language packs carry the sentence', () => {
    const frontend = path.join(__dirname, '..', '..', 'frontend', 'src')
    const jobs = fs.readFileSync(path.join(frontend, 'api', 'systemJobs.ts'), 'utf8').replace(/\r\n/g, '\n')
    assert.match(jobs, /type: 'import-folder',[\s\S]*?\}, LONG_SYSTEM_ACTION_TIMEOUT_MS\)/, 'not the 45 seconds of an ordinary write')
    const pack = (lang) => JSON.parse(fs.readFileSync(path.join(frontend, 'lang', `${lang}.json`), 'utf8'))
    const [en, km] = [pack('en'), pack('km')]
    assert.equal(en.restore_too_large, lib.RESTORE_TOO_LARGE_TEXT)
    assert.equal(en.reset_too_large, lib.RESET_TOO_LARGE_TEXT)
    for (const key of ['restore_too_large', 'reset_too_large', 'restore_still_running']) assert.ok(km[key] && km[key] !== en[key], `km ${key}`)
  })

  if (failed) process.exitCode = 1
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
