// The small backups a reset or a repair takes are kept apart from the full ones: they never push a full backup out, and the
// newest finished full backup is never deleted.
//
// Run: node scripts/test-backup-retention-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
// These fixtures hold R2 bodies as strings, so the writer runs in its plain (non-gzip) form.
globalThis.CompressionStream = undefined

const source = fs.readFileSync(path.join(__dirname, 'test-backup-pure.cjs'), 'utf8')
const end = source.indexOf('let passed = 0')
assert.ok(end > 0, 'fixture boundary')
const { backup, makeFakeD1, makeFakeR2, makeFakeKV } = new Function('require', '__dirname', `${source.slice(0, end)}
return { backup: backupModuleObj.exports, makeFakeD1, makeFakeR2, makeFakeKV }`)(require, __dirname)

// Backup names carry the second, so each one is taken a second after the one before.
const RealDate = Date
let clock = RealDate.now()
global.Date = class extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(clock) }
  static now() { return clock }
}

function world() {
  const schema = { settings: { columns: ['key', 'value'], rows: [] }, customers: { columns: ['id'], rows: [] } }
  return { DB: makeFakeD1(schema), ASSETS: makeFakeR2(), CACHE: makeFakeKV() }
}
async function full(env) { clock += 1000; return (await backup.createCloudflareBackup(env, 'manual')).key }
async function section(env) { clock += 1000; return (await backup.createSectionBackup(env, ['customers'])).key }
async function reset(env) { clock += 1000; return (await backup.createBackupForReset(env)).key }
const stored = async (env) => (await backup.listCloudflareBackups(env)).map((item) => item.key).sort()

let failures = 0
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`) } catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack || error}`) }
}

async function main() {
  await check('two section backups do not push out the two full ones', async () => {
    const env = world()
    const kept = [await full(env), await full(env), await section(env), await section(env)]
    const result = await backup.pruneCloudflareBackups(env)
    assert.deepEqual(result.removed, [])
    assert.deepEqual(await stored(env), kept.sort())
  })

  await check('a backup made before a restore or a reset stays 30 days, however many follow it, and the last three for good', async () => {
    const env = world(), DAY = 24 * 60 * 60 * 1000
    const byHand = [await full(env), await full(env)]
    const before = []
    for (let i = 0; i < 6; i += 1) before.push(await (i % 2 ? section(env) : reset(env)))
    clock += 29 * DAY
    await backup.pruneCloudflareBackups(env)
    assert.deepEqual(await stored(env), [...byHand, ...before].sort(), 'the first one, from before the mistake, is still there, and none of them pushed one made by hand out')
    clock += 2 * DAY
    await backup.pruneCloudflareBackups(env)
    assert.deepEqual(await stored(env), [...byHand, ...before.slice(-3)].sort())
  })

  await check('a backup that was refused is taken away with all that belongs to it', async () => {
    const env = world()
    const good = await full(env), refused = await reset(env)
    await backup.discardBackup(env, refused)
    assert.deepEqual(await stored(env), [good])
    const name = refused.split('/').pop().replace(/\.json$/, '')
    assert.deepEqual((await env.ASSETS.list({ prefix: 'backups/' })).objects.filter((object) => object.key.includes(name)), [])
  })

  await check('the newest finished full backup is never deleted', async () => {
    const env = world()
    await full(env)
    const newest = await full(env)
    await section(env)
    await backup.pruneCloudflareBackups(env, 0, 0)
    assert.ok((await stored(env)).includes(newest))
  })

  if (failures) { console.error(`${failures} check(s) failed`); process.exit(1) }
  console.log('test-backup-retention-pure.cjs: all checks passed')
}
main().catch((error) => { console.error(error); process.exit(1) })
