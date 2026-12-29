'use strict'
// The hold of a restore that stopped without saying so. The platform ends a run at a limit, and nothing after that moment is written, so the
// hold stays in whatever phase it was: nobody could clear it from the page or start again. Now its age decides: silent for ten
// minutes, in any phase, means stopped; a stopped one may be cleared or run again, a running one never.
//
// Drives the REAL routes/backups.ts over every migration (harness/restore_world.cjs).
// Run: node scripts/test-restore-stopped-hold-pure.cjs
const assert = require('node:assert/strict')
const { bundleRoutes, openWorld, PASSWORD } = require('./harness/restore_world.cjs')

let failed = 0
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

const shop = [
  "INSERT INTO suppliers(id,name) VALUES(701,'Supplier A')",
  "INSERT INTO customers(id,name) VALUES(801,'Customer A'),(802,'Customer B')",
  "INSERT INTO products(id,name,stock_quantity) VALUES(501,'Soap',0),(502,'Cream',0)",
]
const PHASES = ['deleting', 'inserting', 'assets', 'failed']
const STOPPED = 610 // seconds without a sign of life
/** The set as if it had been made without this table: whole in itself, its counts add up. */
const setWithout = (text, table) => {
  const set = JSON.parse(text)
  set.summary.tableCount -= 1
  set.summary.rowCount -= set.tables[table].rows.length
  delete set.tables[table]
  return JSON.stringify(set)
}

async function main() {
  const routes = await bundleRoutes()
  const { backupLib, maintenanceLib } = routes
  const world = openWorld()
  world.exec(...shop)
  const tables = backupLib.BACKUP_TABLES.filter((table) => table !== 'audit_logs' && world.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
  const set = await backupLib.createCloudflareBackup(world.env, 'manual')
  const good = world.fingerprint(tables)
  const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString()
  const held = (phase, seconds, extra = {}) => ({ mode: 'restore', token: `token-${phase}`, backupKey: set.key, startedAt: ago(seconds + 60), startedBy: 'admin', phase, updatedAt: ago(seconds), ...extra })
  const clear = (body = {}) => world.request(routes.backups, 'POST', '/maintenance/clear', { force: true, currentPassword: PASSWORD, ...body })
  const restore = (sourceDir = set.key, options) => world.request(routes.backups, 'POST', '/', { type: 'import-folder', sourceDir, currentPassword: PASSWORD }, options)
  const audits = (action) => world.sqlite.prepare('SELECT details FROM audit_logs WHERE action=? ORDER BY id').all(action).map((row) => JSON.parse(row.details))

  await check('the page is told by the server whether a hold has stopped, in every phase', async () => {
    for (const phase of PHASES) {
      for (const [seconds, stopped] of [[5, phase === 'failed'], [130, phase === 'failed'], [590, phase === 'failed'], [STOPPED, true]]) {
        world.setHold(held(phase, seconds))
        const answer = await world.request(routes.backups, 'GET', '/maintenance')
        assert.equal(answer.body.maintenance.stopped, stopped, `${phase}, silent for ${seconds} s`)
        assert.equal(answer.body.maintenance.token, undefined, 'the holder token never leaves the server')
      }
    }
    world.setHold(null)
  })

  await check('a running restore is never cleared, with the right password and force', async () => {
    for (const phase of ['deleting', 'inserting', 'assets']) {
      world.setHold(held(phase, 100))
      const before = world.hold()
      const answer = await clear()
      assert.equal(answer.status, 409, answer.text)
      assert.equal(answer.body.code, 'restore_still_running')
      assert.equal(answer.body.cleared, false)
      assert.equal(world.hold(), before)
    }
  })

  await check('a running restore is never replaced by another one', async () => {
    world.setHold(held('inserting', 100))
    const before = world.hold()
    const rows = world.fingerprint(tables)
    const answer = await restore()
    assert.equal(answer.status, 409, answer.text)
    assert.equal(answer.body.code, 'restore_still_running')
    assert.equal(world.hold(), before)
    assert.deepEqual(world.fingerprint(tables), rows)
  })

  await check('a restore that is alive again between the look and the write keeps its hold (clear and run again)', async () => {
    for (const act of [() => clear(), () => restore()]) {
      world.setHold(held('inserting', STOPPED))
      const alive = held('inserting', 0, { rowsDone: 800 })
      let fired = false
      world.meter.beforeCall = async (n, sql) => {
        if (fired || !/^SELECT u\.id FROM users u JOIN roles|^SELECT password FROM users/.test(sql)) return
        fired = true
        world.meter.beforeCall = null
        world.setHold(alive)
      }
      const rows = world.fingerprint(tables)
      const answer = await act()
      world.meter.beforeCall = null
      assert.ok(fired, 'the running restore reported in between')
      assert.equal(answer.status, 409, answer.text)
      assert.equal(JSON.parse(world.hold()).rowsDone, 800, 'the hold of the restore that lives is still there')
      assert.deepEqual(world.fingerprint(tables), rows)
    }
  })

  await check('a stopped one is cleared in every phase', async () => {
    for (const phase of PHASES) {
      world.setHold(held(phase, STOPPED))
      const answer = await clear()
      assert.equal(answer.status, 200, answer.text)
      assert.equal(answer.body.cleared, true)
      assert.equal(world.hold(), null)
    }
    assert.equal((await clear({ currentPassword: 'wrong' })).body.wasSet, false)
    world.setHold(held('inserting', STOPPED))
    assert.equal((await clear({ currentPassword: 'wrong' })).status, 403, 'and only with the password')
    assert.notEqual(world.hold(), null)
    world.setHold(null)
  })

  await check('run again: the half-restored shop comes back whole, and no moment in between accepts a write', async () => {
    world.exec('DELETE FROM customers', 'DELETE FROM products', "UPDATE suppliers SET name='half restored'")
    world.setHold(held('inserting', STOPPED))
    let unguarded = 0
    world.meter.beforeCall = async () => { if (world.hold() === null) unguarded += 1 }
    const answer = await restore()
    world.meter.beforeCall = null
    assert.equal(answer.status, 200, answer.text)
    assert.deepEqual(world.fingerprint(tables), good)
    assert.equal(world.hold(), null)
    // Only the calls after the release (the cache versions) run without a hold; every one before it saw one.
    assert.ok(unguarded <= 3, `${unguarded} calls without a hold`)
    assert.equal(audits('restore').at(-1).replaced_stopped_restore.phase, 'inserting', 'the history says that it replaced a stopped restore')
    assert.equal(JSON.stringify(audits('restore').at(-1)).includes('token-inserting'), false)
  })

  await check('the restore that was replaced cannot write any more', async () => {
    const old = held('inserting', STOPPED)
    world.setHold(old)
    const stopped = await maintenanceLib.getMaintenance(world.env)
    const next = await maintenanceLib.beginMaintenance(world.env, { backupKey: set.key, startedBy: 'admin', replaceStopped: stopped })
    await assert.rejects(maintenanceLib.restoreStockAuthority(world.env, old.token, set.key), { name: 'MaintenanceAdmissionConflictError' })
    await assert.rejects(maintenanceLib.beginMaintenance(world.env, { backupKey: set.key, startedBy: 'admin', replaceStopped: stopped }), { name: 'MaintenanceAdmissionConflictError' }, 'two people press Run again: one wins')
    assert.equal(await maintenanceLib.endMaintenance(world.env, next.token), true)
  })

  await check('run again with a set that is too large, or one that is refused later, leaves the shop locked: it is still half restored', async () => {
    const half = held('inserting', STOPPED)
    world.setHold(half)
    const text = world.env.ASSETS._text(set.key)
    const large = 'backups/cloudflare/business-os-cloudflare-large.json'
    world.env.ASSETS._set(large, text.replace(/"rowCount":\d+/, '"rowCount":900000'), { customMetadata: { format: 'business-os-cloudflare-backup' } })
    const refused = await restore(large)
    assert.equal(refused.body.code, 'restore_too_large', refused.text)
    assert.deepEqual(JSON.parse(world.hold()), half, 'the old hold is untouched')
    const broken = 'backups/cloudflare/business-os-cloudflare-broken.json'
    world.env.ASSETS._set(broken, setWithout(text, 'products'), { customMetadata: { format: 'business-os-cloudflare-backup' } })
    world.setHold({ ...half, backupKey: broken })
    const rows = world.fingerprint(tables)
    const incomplete = await restore(broken)
    assert.equal(incomplete.status, 409, incomplete.text)
    assert.match(incomplete.body.error, /missing dependency tables/)
    assert.deepEqual(world.fingerprint(tables), rows)
    assert.deepEqual(JSON.parse(world.hold()), { ...half, backupKey: broken }, 'the old hold is untouched')
    // The file changes between the question before the hold and the restore itself: that refusal comes under a hold of its own.
    const swapped = 'backups/cloudflare/business-os-cloudflare-swapped.json'
    const put = (content) => world.env.ASSETS._set(swapped, content, { customMetadata: { format: 'business-os-cloudflare-backup' } })
    const get = world.env.ASSETS.get
    const swapAfter = (reads) => { put(text); world.env.ASSETS.get = async function (key, ...rest) { const object = await get.call(this, key, ...rest); if (key === swapped && --reads === 0) put(setWithout(text, 'products')); return object } }
    try {
      world.setHold({ ...half, backupKey: swapped })
      swapAfter(2) // the plan, and the question whether it finishes the stopped one
      const later = await restore(swapped)
      assert.equal(later.body.code, 'restore_parts_missing', later.text)
      assert.deepEqual(world.fingerprint(tables), rows)
      assert.equal(JSON.parse(world.hold()).phase, 'failed', 'locked, and it can be cleared or run again at once')
      world.setHold(null)
      swapAfter(1)
      assert.equal((await restore(swapped)).body.code, 'restore_parts_missing')
      assert.equal(world.hold(), null, 'control: without a stopped restore before it, the same refusal releases the shop')
    } finally { world.env.ASSETS.get = get }
  })

  await check('a stopped restore is finished by the same set or by a complete one, never by a smaller one: that would unlock a shop with the rest missing', async () => {
    const good = world.fingerprint(tables)
    const text = world.env.ASSETS._text(set.key)
    const put = (name, content) => { const key = `backups/cloudflare/business-os-cloudflare-${name}.json`; world.env.ASSETS._set(key, content, { customMetadata: { format: 'business-os-cloudflare-backup' } }); return key }
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const section = await backupLib.createSectionBackup(world.env, ['customers'], 'manual')
    const complete = put('complete', text)
    world.exec('DELETE FROM products', "UPDATE suppliers SET name='half restored'")
    const half = held('inserting', STOPPED)
    for (const [name, key, code] of [
      ['only customers', section.key, 'restore_not_complete'],
      ['every table but one', put('one-less', setWithout(text, 'suppliers')), 'restore_parts_missing'],
      ['every table, but its rows do not add up', put('miscounted', text.replace(/"rowCount":\d+/, '"rowCount":3')), 'restore_unreadable'],
    ]) {
      world.setHold(half)
      const rows = world.fingerprint(tables)
      const answer = await restore(key)
      assert.equal(answer.status, 409, `${name}: ${answer.text}`)
      assert.equal(answer.body.code, code, name)
      assert.deepEqual(JSON.parse(world.hold()), half, `${name}: the hold is untouched`)
      assert.deepEqual(world.fingerprint(tables), rows, name)
    }
    const finished = await restore(complete)
    assert.equal(finished.status, 200, finished.text)
    assert.equal(world.hold(), null)
    assert.deepEqual(world.fingerprint(tables), good, 'another complete set brings everything back')
    world.setHold({ ...half, backupKey: section.key.split('/').at(-1) })
    assert.equal((await restore(section.key)).status, 200, 'a stopped section restore is run again with that same section')
    assert.equal(world.hold(), null)
    assert.equal((await restore(section.key)).status, 200, 'control: with no stopped restore a section is restored as before')
  })

  await check('an import that waited when the backup was made does not block running it again', async () => {
    world.exec("INSERT INTO import_jobs(id,type,status) VALUES('waiting-import','products','queued')")
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const waiting = await backupLib.createCloudflareBackup(world.env, 'manual')
    assert.equal((await restore(waiting.key)).status, 409, 'control: a real waiting import still stops a restore from starting')
    world.setHold({ ...held('inserting', STOPPED), backupKey: waiting.key })
    const again = await restore(waiting.key)
    assert.equal(again.status, 200, again.text)
    assert.equal(world.hold(), null)
    world.exec("DELETE FROM import_jobs WHERE id='waiting-import'")
  })

  await check('nothing is seeded at start-up while a hold is on: a seeded row would stand in the way of the one coming back', async () => {
    const standard = () => world.sqlite.prepare("SELECT COUNT(*) AS n FROM roles WHERE code IN ('manager','employee')").get().n
    assert.equal(standard(), 0, 'this shop has no standard roles yet')
    const before = world.fingerprint(tables)
    world.setHold(held('inserting', 5))
    routes.invariants.resetCoreDataInvariantsMemo()
    await routes.gate.ensureCoreDataInvariantsForRequest(world.env)
    assert.deepEqual(world.fingerprint(tables), before, 'nothing was seeded under the hold')
    world.setHold(null)
    await routes.gate.ensureCoreDataInvariantsForRequest(world.env)
    assert.ok(standard() > 0, 'and the very next request without a hold seeds them')
    assert.equal((await restore()).status, 200)
    assert.deepEqual(world.fingerprint(tables), before, 'the restore takes the seeded ones away again')
  })

  await check('a file without a single table is not a backup, with or without a stopped restore', async () => {
    const empty = 'backups/cloudflare/business-os-cloudflare-empty.json'
    world.env.ASSETS._set(empty, '{}', { customMetadata: { format: 'business-os-cloudflare-backup' } })
    for (const before of [null, held('inserting', STOPPED), { ...held('inserting', STOPPED), backupKey: empty }]) {
      world.setHold(before)
      const rows = world.fingerprint(['audit_logs', ...tables])
      const answer = await restore(empty)
      assert.equal(answer.status, 409, answer.text)
      assert.equal(answer.body.code, 'restore_unreadable')
      assert.deepEqual(world.hold() && JSON.parse(world.hold()), before, 'the hold is as it was')
      assert.deepEqual(world.fingerprint(['audit_logs', ...tables]), rows, 'and no restore is written into the history')
    }
    world.setHold(null)
  })

  await check('a half-restored shop is not backed up: that set would push out a good one', async () => {
    world.setHold(held('failed', STOPPED))
    const sets = () => [...world.env.ASSETS._store.keys()].filter((key) => key.startsWith('backups/cloudflare/')).sort()
    const before = sets()
    const answer = await world.request(routes.backups, 'POST', '/', { type: 'export-folder' })
    assert.equal(answer.status, 503, answer.text)
    assert.equal(answer.body.code, 'maintenance_active')
    assert.deepEqual(sets(), before)
    world.setHold(null)
  })

  await check('a slow restore keeps showing life, also while it copies pictures', async () => {
    assert.ok(maintenanceLib.RESTORE_SILENT_MS >= 4 * backupLib.RESTORE_BEAT_MS)
    const pictures = Array.from({ length: 6 }, (_, index) => `uploads/p${index}.jpg`)
    const jpeg = (index) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]), Buffer.alloc(64, index), Buffer.from([0xff, 0xd9])])
    pictures.forEach((key, index) => world.env.ASSETS._set(key, jpeg(index), { httpMetadata: { contentType: 'image/jpeg' } }))
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const withPictures = await backupLib.createCloudflareBackup(world.env, 'manual')
    assert.equal(withPictures.status, 'finalized')
    const hold = await maintenanceLib.beginMaintenance(world.env, { backupKey: withPictures.key, startedBy: 'admin' })
    const realNow = Date.now
    const get = world.env.ASSETS.get
    let clock = realNow()
    Date.now = () => clock
    world.env.ASSETS.get = async (key, options) => { if (key.startsWith('backups/asset-pool/')) clock += 20_000; return get(key, options) } // each picture takes 20 s
    const signs = []
    try {
      await backupLib.restoreCloudflareBackup(world.env, withPictures.key, async (step) => { signs.push([step.phase, clock]) }, hold.token)
    } finally { Date.now = realNow; world.env.ASSETS.get = get }
    const copying = signs.filter(([phase]) => phase === 'assets').map(([, at]) => at)
    assert.ok(copying.length >= 3, `${copying.length} signs of life in two minutes of copying`)
    for (let index = 1; index < copying.length; index += 1) assert.ok(copying[index] - copying[index - 1] < maintenanceLib.RESTORE_SILENT_MS / 2)
    assert.equal(await maintenanceLib.endMaintenance(world.env, hold.token), true)
  })

  await check('the run is kept going when the caller goes away', async () => {
    const answer = await restore()
    assert.equal(answer.status, 200, answer.text)
    assert.equal(answer.kept.length, 1, 'the whole run is handed to waitUntil')
    await answer.kept[0]
  })

  // Last: without the fix it leaves this world with nobody who can sign in, and every check after it would fail for that reason.
  await check('wherever a restore is cut off, the accounts are there to sign in and run it again', async () => {
    world.setHold(null)
    const good = world.fingerprint(tables)
    const accounts = world.count('users')
    assert.ok(accounts > 0)
    world.meter.log = []
    world.meter.batches = []
    assert.equal((await restore()).status, 200)
    const { log, batches } = world.meter
    world.meter.log = world.meter.batches = null
    const deletes = batches.findIndex((statements) => statements.includes('DELETE FROM "users"'))
    const cleared = log.map((sql, index) => (sql.startsWith('batch(') ? index + 1 : 0)).filter(Boolean)[deletes]
    assert.ok(cleared > 0, 'the transaction that deletes is found')
    for (const limit of [cleared, cleared + 1, cleared + 6, cleared + 20, cleared + 150]) {
      const cut = await restore(set.key, { limit })
      assert.equal(cut.status, 500, `cut at ${limit}: ${cut.text}`)
      assert.equal(world.count('users'), accounts, `cut at ${limit}`)
      const stopped = JSON.parse(world.hold())
      world.setHold({ ...stopped, updatedAt: ago(STOPPED) })
      const again = await restore()
      assert.equal(again.status, 200, `run again after ${limit}: ${again.text}`)
      assert.deepEqual(world.fingerprint(tables), good)
    }
  })

  if (failed) process.exitCode = 1
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
