// A full or factory reset deletes the uploaded pictures, so it may only run once the fresh backup has copied all of them.
// The real backup writer on Free limits (20 pictures a run) with 25 pictures: not ready, then the running copy is waited
// for (no second set), then ready, and that set brings every picture back after the wipe.
//
// Run: node scripts/test-backup-before-reset-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
// These fixtures hold R2 bodies as strings, so the writer runs in its plain (non-gzip) form.
globalThis.CompressionStream = undefined

const source = fs.readFileSync(path.join(__dirname, 'test-backup-pure.cjs'), 'utf8')
const end = source.indexOf('let passed = 0')
assert.ok(end > 0, 'fixture boundary')
const fixture = new Function('require', '__dirname', `${source.slice(0, end)}
return { backup: backupModuleObj.exports, makeFakeD1, makeRestoreD1, makeFakeR2, makeFakeKV, makeFakeQueue, restoreOwned }`)(require, __dirname)
const { backup, makeFakeD1, makeRestoreD1, makeFakeR2, makeFakeKV, makeFakeQueue, restoreOwned } = fixture

// Backup names carry the second, so each step runs a second (or more) later than the one before.
const RealDate = Date
let clock = RealDate.now()
global.Date = class extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(clock) }
  static now() { return clock }
}
const later = (ms = 1000) => { clock += ms }

const PICTURES = 25
const pictureKeys = Array.from({ length: PICTURES }, (_, i) => `uploads/p-${String(i).padStart(2, '0')}.gif`)

function world({ queue = true } = {}) {
  const schema = { settings: { columns: ['key', 'value'], rows: [{ key: 'business_name', value: 'Acme' }] } }
  const assets = Object.fromEntries(pictureKeys.map((key) => [key, { body: `GIF89a${key}` }]))
  const env = { PLAN_TIER: 'free', DB: makeFakeD1(schema), ASSETS: makeFakeR2(assets), CACHE: makeFakeKV() }
  if (queue) env.BACKUP_QUEUE = makeFakeQueue()
  return { env, schema }
}
const sets = async (env) => (await backup.listCloudflareBackups(env)).length
const pooled = (env) => [...env.ASSETS._store.keys()].filter((key) => key.startsWith('backups/asset-pool/')).length
async function ready(env) {
  later()
  const { key, ...said } = await backup.createBackupForReset(env)
  if (said.ready) assert.match(key, /^backups\/cloudflare\/.+\.json$/)
  return said
}

let failures = 0
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`) } catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack || error}`) }
}

async function main() {
  await check('a backup still copying pictures is not enough, and asking again waits for it instead of starting another', async () => {
    const { env } = world()
    assert.deepEqual(await ready(env), { ready: false, copied: 20, total: PICTURES })
    assert.deepEqual(await ready(env), { ready: false, copied: 20, total: PICTURES })
    assert.equal(await sets(env), 1)
    assert.equal(env.BACKUP_QUEUE.sent.length, 1)
  })

  await check('once the copy has finished a fresh backup is complete at once, and it brings the pictures back after a wipe', async () => {
    const { env, schema } = world()
    await ready(env)
    await backup.continueCloudflareBackupAssetCopy(env, env.BACKUP_QUEUE.sent[0].backupName)
    schema.settings.rows[0].value = 'Changed after the first try'
    assert.deepEqual(await ready(env), { ready: true, copied: PICTURES, total: PICTURES })
    assert.equal(pooled(env), PICTURES, 'no picture is copied twice')
    const newest = (await backup.listCloudflareBackups(env))[0]
    assert.equal(newest.finalized, true)

    await env.ASSETS.delete(pictureKeys)
    env.DB = makeRestoreD1(schema)
    schema.settings.rows = []
    const result = await restoreOwned(env, newest.key)
    assert.equal(result.restoredAssets, PICTURES)
    assert.deepEqual(schema.settings.rows, [{ key: 'business_name', value: 'Changed after the first try' }], 'the set holds the data as of the last try')
  })

  await check('a copy that stopped moving is not waited for: the next try starts again from what is already copied', async () => {
    const { env } = world()
    await ready(env)
    later(16 * 60 * 1000)
    const { key, ...said } = await backup.createBackupForReset(env)
    assert.ok(key)
    assert.deepEqual(said, { ready: true, copied: PICTURES, total: PICTURES })
    assert.equal(await sets(env), 2)
  })

  await check('without a queue each try copies more, so it gets there instead of refusing for ever', async () => {
    const { env } = world({ queue: false })
    env.ASSETS = makeFakeR2(Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`uploads/n-${String(i).padStart(2, '0')}.gif`, { body: `GIF89a${i}` }])))
    const tries = [await ready(env), await ready(env), await ready(env)]
    assert.deepEqual(tries, [{ ready: false, copied: 20, total: 45 }, { ready: false, copied: 40, total: 45 }, { ready: true, copied: 45, total: 45 }])
  })

  if (failures) { console.error(`${failures} check(s) failed`); process.exit(1) }
  console.log('test-backup-before-reset-pure.cjs: all checks passed')
}
main().catch((error) => { console.error(error); process.exit(1) })
