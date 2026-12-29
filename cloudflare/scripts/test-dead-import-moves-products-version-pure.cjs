'use strict'
// A queued job that saved product rows and was then cut off for good (its last retry failed, or it went silent) must still move the 'products' cache version:
// the filter lists, the units, the categories and the till's search list are kept for an hour under it. Runs the real queue handler and the two real reapers.
// Run (from cloudflare/): node scripts/test-dead-import-moves-products-version-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const ts = require('typescript')
const { D1Compat } = require('./harness/d1compat.cjs')

const SRC = path.join(__dirname, '..', 'src')
const bumps = []
let failBump = false
let db
const quiet = () => new Proxy({}, { get: (_target, key) => (key === '__esModule' ? true : key === 'then' ? undefined : () => undefined) })
const run = (sql) => ({ run: async (params) => { const result = db.prepare(sql).run(params); return { changes: result.meta?.changes ?? 0 } }, get: async (params) => db.prepare(sql).get(params) })
const cache = { bumpVersion: async (_env, name) => { bumps.push(name); if (failBump) throw new Error('KV refused') }, bumpVersions: async (_env, names) => { bumps.push(...names); if (failBump) throw new Error('KV refused') } }
const stubs = {
  cache,
  importMaintenanceFence: { getImportFencedDb: async () => ({ prepare: run }), isImportMaintenanceFenceError: () => false },
  db: { getImportFencedDb: async () => ({ prepare: run }), isImportMaintenanceFenceError: () => false, isRetryableD1Error: () => false },
  importEngine: { markJobFailed: async () => {}, runImportAnalyze: async () => {}, runImportApply: async () => {} },
  importIncomingFiles: { purgeImportIncomingFiles: async () => {} },
  queueDispatch: { registerInlineImportRunner: () => {} },
}
function load(rel) {
  const file = path.join(SRC, rel)
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: file }).outputText
  const mod = { exports: {} }
  const own = (name) => (name.startsWith('.') ? stubs[path.basename(name)] || quiet() : require(name))
  new Function('exports', 'require', 'module', code)(mod.exports, own, mod)
  return mod.exports
}
const OLD = '2000-01-01 00:00:00'
function fresh() {
  const raw = new DatabaseSync(':memory:')
  raw.exec(`CREATE TABLE import_jobs (id TEXT PRIMARY KEY, type TEXT, status TEXT, phase TEXT, last_error TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, finished_at TEXT);
    CREATE TABLE bulk_delete_jobs (id TEXT PRIMARY KEY, status TEXT, last_error TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, finished_at TEXT)`)
  db = new D1Compat(raw); bumps.length = 0; failBump = false
}
const status = (table, id) => db.prepare(`SELECT status FROM ${table} WHERE id = @id`).get({ id }).status
let passed = 0
// Node ends quietly when an awaited promise never settles: only the last line makes this file green.
process.exitCode = 1
const warned = []
console.warn = (...parts) => { warned.push(parts.join(' ')) }
console.error = () => {}
const check = async (name, body) => { fresh(); warned.length = 0; await body(); passed += 1; console.log(`PASS ${name}`) }

async function main() {
  const queue = load('queue.ts')
  const table = (kind) => (kind === 'bulk-delete' ? 'bulk_delete_jobs' : 'import_jobs')
  const dead = async (kind) => {
    const message = { body: { jobId: 'j', kind }, attempts: 3, acked: 0, ack() { this.acked += 1 }, retry() { throw new Error('retried') } }
    await queue.handleImportDeadLetterQueue({ messages: [message] }, {})
    return message.acked
  }
  await check('the last retry of an import or a bulk removal failed: the version moves once', async () => {
    for (const kind of ['apply', 'bulk-delete']) {
      bumps.length = 0
      db.prepare(`INSERT INTO ${table(kind)} (id, status) VALUES ('j', 'processing')`).run()
      assert.equal(await dead(kind), 1); assert.deepEqual(bumps, ['products'], kind)
      assert.ok(db.prepare(`SELECT finished_at FROM ${table(kind)} WHERE id = 'j'`).get().finished_at, 'closed')
      // Closed already, here or by a cancel that announced it: a second message moves nothing.
      assert.equal(await dead(kind), 1); assert.deepEqual(bumps, ['products'], `${kind} again`)
    }
  })
  await check('an analysis saves no product: it moves nothing', async () => {
    db.prepare("INSERT INTO import_jobs (id, status) VALUES ('j', 'analyzing')").run()
    assert.equal(await dead('analyze'), 1); assert.deepEqual(bumps, [])
  })
  await check('a version that cannot be moved is written to the log and never brings the dead message back', async () => {
    for (const kind of ['apply', 'bulk-delete']) {
      failBump = true; warned.length = 0
      db.prepare(`INSERT INTO ${table(kind)} (id, status) VALUES ('j', 'processing')`).run()
      assert.equal(await dead(kind), 1); assert.match(warned.join('\n'), /version/, kind)
      assert.ok(db.prepare(`SELECT finished_at FROM ${table(kind)} WHERE id = 'j'`).get().finished_at, 'the job is closed all the same')
    }
  })

  const { reapStalledImportJobs } = load('routes/importJobs.ts')
  await check('a silent import is closed and the version moves; a running one and an empty look move nothing', async () => {
    await reapStalledImportJobs({}); assert.deepEqual(bumps, [])
    db.prepare("INSERT INTO import_jobs (id, type, status) VALUES ('live', 'products', 'running')").run()
    await reapStalledImportJobs({}); assert.deepEqual(bumps, []); assert.equal(status('import_jobs', 'live'), 'running')
    db.prepare("INSERT INTO import_jobs (id, type, status, updated_at) VALUES ('dead', 'products', 'applying', @at)").run({ at: OLD })
    failBump = true
    await reapStalledImportJobs({}); assert.deepEqual(bumps, ['products']); assert.equal(status('import_jobs', 'dead'), 'failed'); assert.match(warned.join('\n'), /version/)
    await reapStalledImportJobs({}); assert.deepEqual(bumps, ['products'], 'the next look finds nothing and moves nothing')
  })

  const { reapStalledBulkDeleteJobs } = load('lib/bulkDeleteEngine.ts')
  await check('a silent bulk removal is closed and the version moves; without one nothing moves', async () => {
    db.prepare("INSERT INTO bulk_delete_jobs (id, status) VALUES ('live', 'processing')").run()
    await reapStalledBulkDeleteJobs({}); assert.deepEqual(bumps, [])
    db.prepare("INSERT INTO bulk_delete_jobs (id, status, updated_at) VALUES ('dead', 'processing', @at)").run({ at: OLD })
    failBump = true
    await reapStalledBulkDeleteJobs({}); assert.deepEqual(bumps, ['products']); assert.equal(status('bulk_delete_jobs', 'dead'), 'failed'); assert.match(warned.join('\n'), /version/)
    await reapStalledBulkDeleteJobs({}); assert.deepEqual(bumps, ['products'], 'the next look finds nothing and moves nothing')
  })
  console.log(`${passed} checks passed.`)
  process.exitCode = 0
}
main().catch((error) => { process.stdout.write('FAIL ' + (error.stack || error) + '\n') })
