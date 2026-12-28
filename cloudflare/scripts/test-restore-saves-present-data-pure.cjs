'use strict'
// A restore replaces everything the shop has now. So it backs that up first, or it does not start: advice on the page is not enough.
//
//   saved first     the set is whole before the first delete, the answer and the history name it, and it brings the shop back as it was
//   cannot be made  nothing changed, no hold, a coded sentence. Only a second confirmation (`withoutBackup`) goes on without it
//   stopped while saving  no row was touched: it may be cleared, or run again, with or without that backup
//   half restored   what is there is no state anybody wants back, so running it again makes no further set
//   retention       sets made by themselves never push out one that somebody made
//
// Drives the REAL routes/backups.ts over every migration (harness/restore_world.cjs).
// Run: node scripts/test-restore-saves-present-data-pure.cjs
const assert = require('node:assert/strict')
const { gunzipSync } = require('node:zlib')
const { bundleRoutes, openWorld, PASSWORD } = require('./harness/restore_world.cjs')

let failed = 0
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

const PREFIX = 'backups/cloudflare/'
const STOPPED = 610 // seconds without a sign of life
const DELETES = /^batch\((\d+)\)$/

async function main() {
  const { backups, backupLib, planTier } = await bundleRoutes()
  const open = (options) => {
    const world = openWorld(options)
    world.exec("INSERT INTO suppliers(id,name) VALUES(701,'Supplier A')", "INSERT INTO customers(id,name) VALUES(801,'Customer A')", "INSERT INTO products(id,name,stock_quantity) VALUES(501,'Soap',0)")
    return world
  }
  const world = open()
  const tables = backupLib.BACKUP_TABLES.filter((table) => table !== 'audit_logs' && world.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
  const wanted = await backupLib.createCloudflareBackup(world.env, 'manual')
  const atBackup = world.fingerprint(tables)
  world.exec("UPDATE customers SET name='Renamed today'", "INSERT INTO customers(id,name) VALUES(802,'New today')")
  const today = world.fingerprint(tables)
  const restore = (sourceDir, body = {}, options) => world.request(backups, 'POST', '/', { type: 'import-folder', sourceDir, currentPassword: PASSWORD, ...body }, options)
  const sets = async () => (await backupLib.listCloudflareBackups(world.env)).map((item) => item.key).sort()
  const silent = (state, seconds = STOPPED) => ({ ...state, updatedAt: new Date(Date.now() - seconds * 1000).toISOString() })
  const untouched = (what) => { assert.deepEqual(world.fingerprint(tables), today, what); assert.equal(world.hold(), null, 'and the shop is not locked') }
  /** Runs `act` while `method` of the file store fails the way `broken` says. */
  const withStore = async (method, broken, act) => {
    const real = world.env.ASSETS[method]
    world.env.ASSETS[method] = broken
    try { return await act() } finally { world.env.ASSETS[method] = real }
  }
  const noStore = (act) => withStore('createMultipartUpload', async () => { throw new Error('the file store is away') }, act)

  let saved = ''
  await check('the present data is saved before the first row is deleted, and the answer and the history name the set', async () => {
    const before = await sets()
    let atFirstDelete = null
    world.meter.beforeCall = async (_n, sql) => {
      // The delete plan is the one large transaction: a statement per table.
      if (atFirstDelete || Number(DELETES.exec(sql)?.[1]) < tables.length || !JSON.parse(world.hold() || '{}').phase || JSON.parse(world.hold()).phase !== 'deleting') return
      atFirstDelete = { sets: await sets(), rows: world.fingerprint(tables) }
    }
    const answer = await restore(wanted.key)
    world.meter.beforeCall = null
    assert.equal(answer.status, 200, answer.text)
    assert.deepEqual(world.fingerprint(tables), atBackup)
    saved = answer.body.item.result.restore.presentBackup
    assert.ok(saved.startsWith(PREFIX) && saved !== wanted.key, saved)
    assert.ok(atFirstDelete, 'the delete was seen')
    assert.deepEqual(atFirstDelete.rows, today)
    assert.deepEqual(atFirstDelete.sets, [...before, saved].sort(), 'the set is there, whole, before the delete')
    const audit = JSON.parse(world.sqlite.prepare("SELECT details FROM audit_logs WHERE action='restore' ORDER BY id DESC").get().details)
    assert.equal(audit.present_backup, saved)
  })

  await check('that set brings the shop back exactly as it was before the restore', async () => {
    const answer = await restore(saved)
    assert.equal(answer.status, 200, answer.text)
    untouched('today again')
  })

  await check('no backup, no restore: nothing changed, no hold, no file, a coded sentence', async () => {
    const before = await sets()
    const answers = [
      await noStore(() => restore(wanted.key)),
      await (async () => {
        world.meter.beforeCall = async (_n, sql) => { if (/^SELECT rowid AS "\w+", \* FROM "customers"/.test(sql)) throw new Error('D1_ERROR: database disk image is malformed') }
        try { return await restore(wanted.key) } finally { world.meter.beforeCall = null }
      })(),
    ]
    for (const answer of answers) {
      assert.equal(answer.status, 409, answer.text)
      assert.deepEqual(answer.body, { code: 'restore_backup_failed', error: 'A backup of the present data could not be made. No data was changed.' })
      untouched('every row as it was')
    }
    assert.deepEqual(await sets(), before)
  })

  await check('more rows than one run can save as well is known before the first is read, and going on without a backup is no way round it', async () => {
    planTier.__resetPlanTierCacheForTests()
    const free = open({ planTier: 'free' })
    const set = await backupLib.createCloudflareBackup(free.env, 'manual')
    free.pretendRows('audit_logs', (id) => `INSERT INTO audit_logs(id,action) VALUES(${id},'made up')`, 400_000)
    const uploads = free.env.ASSETS._store.size
    const ask = (body) => free.request(backups, 'POST', '/', { type: 'import-folder', sourceDir: set.key, currentPassword: PASSWORD, ...body }, { limit: 1_000 })
    for (const body of [{}, { withoutBackup: true }]) {
      const answer = await ask(body)
      assert.equal(answer.status, 409, answer.text)
      assert.equal(answer.body.code, 'restore_too_large')
      assert.ok(answer.calls < 100, `${answer.calls} calls`)
    }
    assert.equal(free.env.ASSETS._store.size, uploads)
    assert.equal(free.hold(), null)
    free.stopPretending()
    assert.equal((await ask()).status, 200, 'an ordinary Free shop is saved and restored inside its 1,000 calls')
    planTier.__resetPlanTierCacheForTests()
  })

  await check('the second confirmation goes on without it, but still tries', async () => {
    const without = await noStore(() => restore(wanted.key, { withoutBackup: true }))
    assert.equal(without.status, 200, without.text)
    assert.equal(without.body.item.result.restore.presentBackup, null)
    assert.deepEqual(world.fingerprint(tables), atBackup)
    assert.equal((await restore(saved, { withoutBackup: true })).body.item.result.restore.presentBackup?.startsWith(PREFIX), true, 'made when it can be')
    untouched('today again')
    for (const value of ['true', 1, {}]) assert.equal((await noStore(() => restore(wanted.key, { withoutBackup: value }))).status, 409, 'only a plain true is a confirmation')
    untouched('every row as it was')
  })

  await check('stopped while it saved: nothing was touched, so it can be cleared, or run again with or without that backup', async () => {
    const stopSaving = async () => {
      let limit = Infinity
      world.meter.beforeCall = async (n) => { if (limit === Infinity && JSON.parse(world.hold() || '{}').phase === 'saving' && n > 60) { limit = n; world.meter.limit = n } }
      const answer = await restore(wanted.key)
      world.meter.beforeCall = null
      assert.ok(answer.status >= 500 || answer.status === 409, answer.text)
      const hold = JSON.parse(world.hold())
      assert.equal(hold.phase, 'saving')
      assert.deepEqual(world.fingerprint(tables), today)
      return hold
    }
    for (const act of ['clear', 'again', 'without']) {
      const hold = await stopSaving()
      world.setHold(silent({ ...hold, error: undefined }, 590))
      assert.equal((await restore(wanted.key)).body.code, 'restore_still_running')
      world.setHold(silent({ ...hold, error: undefined }))
      if (act === 'clear') {
        assert.equal((await world.request(backups, 'POST', '/maintenance/clear', { force: true, currentPassword: PASSWORD })).status, 200)
        untouched('cleared: the shop as it was')
        continue
      }
      const answer = await restore(wanted.key, act === 'without' ? { withoutBackup: true } : {})
      assert.equal(answer.status, 200, answer.text)
      assert.equal(Boolean(answer.body.item.result.restore.presentBackup), act === 'again')
      assert.deepEqual(world.fingerprint(tables), atBackup)
      assert.equal((await restore(saved)).status, 200)
      untouched('today again')
    }
  })

  await check('a release that fails after a refused save leaves a hold that says so, and the next restore still saves first', async () => {
    let broken = true
    world.meter.beforeCall = async (_n, sql) => { if (broken && /^DELETE FROM system_flags WHERE key = \? AND value = \?/.test(sql)) { broken = false; throw new Error('D1_ERROR: network') } }
    await noStore(() => restore(wanted.key))
    world.meter.beforeCall = null
    assert.equal(broken, false, 'the release was tried')
    const state = (await world.request(backups, 'GET', '/maintenance')).body.maintenance
    assert.deepEqual([state.phase, state.stopped], ['saving', true])
    const answer = await restore(wanted.key)
    assert.equal(answer.status, 200, answer.text)
    assert.ok(answer.body.item.result.restore.presentBackup)
    assert.equal((await restore(answer.body.item.result.restore.presentBackup)).status, 200)
    untouched('today again')
  })

  await check('a half-restored shop is not saved: running it again makes no further set', async () => {
    const before = await sets()
    world.exec('DELETE FROM customers')
    world.setHold(silent({ mode: 'restore', token: 'old', backupKey: saved, startedAt: new Date(Date.now() - 900_000).toISOString(), startedBy: 'admin', phase: 'inserting' }))
    const answer = await restore(saved)
    assert.equal(answer.status, 200, answer.text)
    assert.equal(answer.body.item.result.restore.presentBackup, null)
    assert.deepEqual(await sets(), before)
    untouched('whole again')
  })

  await check('a restore of a backup from before a table joined stops half-way: the set it saved first finishes it, a smaller one does not', async () => {
    const { body } = world.env.ASSETS._store.get(wanted.key)
    const older = JSON.parse((body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body).toString('utf8'))
    older.summary.tableCount -= 1
    older.summary.rowCount -= older.tables.customer_merge_map_0166.rows.length
    delete older.tables.customer_merge_map_0166
    const olderKey = `${PREFIX}business-os-cloudflare-test-older.json`
    world.env.ASSETS._set(olderKey, JSON.stringify(older), { customMetadata: { source: 'manual', scope: 'full', format: 'business-os-cloudflare-backup' } })
    const before = await sets()
    world.meter.beforeCall = async (n) => { if (world.meter.limit === Infinity && JSON.parse(world.hold() || '{}').phase === 'inserting') world.meter.limit = n + 20 }
    const stopped = await restore(olderKey)
    world.meter.beforeCall = null
    assert.notEqual(stopped.status, 200, stopped.text)
    assert.notDeepEqual(world.fingerprint(tables), today, 'rows are missing now')
    const [first] = (await sets()).filter((key) => !before.includes(key))
    const told = await world.request(backups, 'GET', '/maintenance')
    assert.equal(told.body.maintenance.presentBackup, first, 'the page is told the name of the set with the last whole data')
    world.setHold(silent({ ...JSON.parse(world.hold()), error: undefined }))
    await new Promise((resolve) => setTimeout(resolve, 1000)) // sets are named by the second
    const few = await backupLib.createSectionBackup(world.env, ['settings'], 'manual')
    assert.equal((await restore(few.key)).body.code, 'restore_not_complete', 'the other tables would stay empty')
    const answer = await restore(first)
    assert.equal(answer.status, 200, answer.text)
    assert.equal(answer.body.item.result.restore.presentBackup, first, 'and the run that finishes it still names it')
    untouched('today again')
  })

  await check('something saved between the backup and the delete: nothing is deleted, it is still there, and the next try goes through', async () => {
    let slipped = 0
    world.meter.beforeCall = async (_n, sql) => {
      if (slipped || !sql.startsWith('batch(') || JSON.parse(world.hold() || '{}').phase !== 'deleting') return
      slipped = 1
      world.sqlite.exec("INSERT INTO customers(id,name) VALUES(99001,'Came in between')")
    }
    const refused = await restore(wanted.key)
    world.meter.beforeCall = null
    assert.deepEqual([slipped, refused.status, refused.body.code], [1, 409, 'restore_data_changed'], refused.text)
    assert.equal(world.sqlite.prepare('SELECT COUNT(*) AS n FROM customers WHERE id=99001').get().n, 1)
    world.sqlite.exec('DELETE FROM customers WHERE id=99001')
    untouched('every row as it was')
    const again = await restore(saved)
    assert.equal(again.status, 200, again.text)
  })

  await check('sets that were made by themselves never push out one that somebody made, and of those older than 30 days the newest three stay', async () => {
    const shelf = open()
    const named = (day, scope) => `${PREFIX}business-os-cloudflare-202612${String(day).padStart(2, '0')}-${scope}.json`
    const text = JSON.stringify({ format: 'business-os-cloudflare-backup', formatVersion: 1, tables: {}, summary: { tableCount: 0, rowCount: 0 } })
    const put = (day, scope) => {
      const made = new Date(Date.now() - (60 - day) * 24 * 60 * 60 * 1000)
      shelf.env.ASSETS._set(named(day, scope), text, { customMetadata: { source: 'manual', scope, createdAt: made.toISOString(), format: 'business-os-cloudflare-backup' } })
      shelf.env.ASSETS._store.get(named(day, scope)).uploaded = made
    }
    put(1, 'full'); put(2, 'full'); put(3, 'full')
    for (let day = 10; day < 15; day += 1) put(day, 'section')
    await backupLib.pruneCloudflareBackups(shelf.env)
    const left = (await backupLib.listCloudflareBackups(shelf.env)).map((item) => item.key).sort()
    assert.deepEqual(left, [named(2, 'full'), named(3, 'full'), ...[12, 13, 14].map((day) => named(day, 'section'))].sort())
  })
}

main().catch((error) => { failed += 1; console.error(error) }).finally(() => { if (failed) process.exit(1) })
