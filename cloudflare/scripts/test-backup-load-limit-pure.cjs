'use strict'
// The one way past the size of a restore is for the loading tool (lib/backupLoad.ts). The app keeps its limit: no request
// reaches that way, whatever its body says, and only the tool's file names it.
// Run: node scripts/test-backup-load-limit-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { bundleRoutes, openWorld, PASSWORD } = require('./harness/restore_world.cjs')

const SRC = path.resolve(__dirname, '..', 'src')
const customerNumber = (id) => `INSERT INTO customers(id,name,phone) VALUES(${id},'Customer ${id}','0${10_000_000 + id}')`

const sources = (folder) => fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
  (entry.isDirectory() ? sources(path.join(folder, entry.name)) : entry.name.endsWith('.ts') ? [path.join(folder, entry.name)] : []))

/** True when the file passes restoreCloudflareBackup its sixth argument, the one past the limit, however the call is laid out. */
function passesUnbounded(file, text) {
  let found = false
  const visit = (node) => {
    if (ts.isCallExpression(node) && /(^|\.)restoreCloudflareBackup$/.test(node.expression.getText()) && node.arguments.length > 5) found = true
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true))
  return found
}

async function main() {
  const routes = await bundleRoutes()
  const lib = routes.backupLib
  const world = openWorld()
  world.pretendRows('customers', customerNumber, 120_000)
  const large = await lib.createCloudflareBackup(world.env, 'manual')
  world.stopPretending()
  const tables = ['customers', 'users', 'settings']
  const before = world.fingerprint(tables)

  const answer = await world.request(routes.backups, 'POST', '/', { type: 'import-folder', sourceDir: large.key, currentPassword: PASSWORD, unbounded: true, offline: true, presentData: 'leave' }, { limit: 1000 })
  assert.equal(answer.status, 409, answer.text)
  assert.equal(answer.body.code, 'restore_too_large')
  assert.deepEqual(world.fingerprint(tables), before)
  assert.equal(world.hold(), null)
  console.log('PASS a request that says "unbounded" is refused like any other: nothing changed')

  await assert.rejects(lib.restoreCloudflareBackup(world.env, large.key, undefined, 'none'), (error) => error.code === 'restore_too_large')
  console.log('PASS without the word the function refuses too')

  const callers = []
  for (const file of sources(SRC)) {
    const name = path.relative(SRC, file).split(path.sep).join('/')
    const text = fs.readFileSync(file, 'utf8')
    // The last argument of a restore, and the reading that has no limit.
    if (name !== 'lib/backup.ts' && (/\bexamineSetForLoad\b/.test(text) || passesUnbounded(file, text))) callers.push(name)
    if (name !== 'lib/backupLoad.ts') assert.ok(!/from '\.+\/(lib\/)?backupLoad'/.test(text), `${name} imports the tool`)
  }
  assert.deepEqual(callers, ['lib/backupLoad.ts'])
  console.log('PASS only the loading tool names the way past the limit, and no file imports it')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
