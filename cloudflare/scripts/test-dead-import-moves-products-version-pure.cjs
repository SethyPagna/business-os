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
let db
const quiet = () => new Proxy({}, { get: (_target, key) => (key === '__esModule' ? true : key === 'then' ? undefined : () => undefined) })
const run = (sql) => ({ run: async (params) => { const result = db.prepare(sql).run(params); return { changes: result.meta?.changes ?? 0 } }, get: async (params) => db.prepare(sql).get(params) })
// The real functions never throw (lib/cache.ts logs a version it could not move), so no caller here guards against it.
const cache = { bumpVersion: async (_env, name) => { bumps.push(name) } }
let outcome = { applied: 1, failed: 0 }
const stubs = {
  cache,
  importMaintenanceFence: { getImportFencedDb: async () => ({ prepare: run }), isImportMaintenanceFenceError: () => false },
  db: { getImportFencedDb: async () => ({ prepare: run }), isImportMaintenanceFenceError: () => false, isRetryableD1Error: () => false },
  importEngine: { markJobFailed: async () => {}, runImportAnalyze: async () => {}, runImportApply: async () => outcome, isImportApplyAuthorizationError: () => false },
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
  db = new D1Compat(raw); bumps.length = 0
}
const status = (table, id) => db.prepare(`SELECT status FROM ${table} WHERE id = @id`).get({ id }).status
let passed = 0
// Node ends quietly when an awaited promise never settles: only the last line makes this file green.
process.exitCode = 1
console.error = () => {}
const check = async (name, body) => { fresh(); await body(); passed += 1; console.log(`PASS ${name}`) }

async function main() {
  const queue = load('queue.ts')
  const table = (kind) => (kind === 'bulk-delete' ? 'bulk_delete_jobs' : 'import_jobs')
  const dead = async (kind) => {
    const message = { body: { jobId: 'j', kind }, attempts: 3, acked: 0, ack() { this.acked += 1 }, retry() { throw new Error('retried') } }
    await queue.handleImportDeadLetterQueue({ messages: [message] }, {})
    return message.acked
  }
  await check('the last retry of an import or a bulk removal failed: the version moves, also when the job was closed before', async () => {
    for (const kind of ['apply', 'bulk-delete']) {
      bumps.length = 0
      db.prepare(`INSERT INTO ${table(kind)} (id, status) VALUES ('j', 'processing')`).run()
      assert.equal(await dead(kind), 1); assert.deepEqual(bumps, ['products'], kind)
      assert.ok(db.prepare(`SELECT finished_at FROM ${table(kind)} WHERE id = 'j'`).get().finished_at, 'closed')
      // finished_at stays from here on: a Retry that saves more and dies, or a run the reaper gave up too early, ends in a second dead letter.
      assert.equal(await dead(kind), 1); assert.deepEqual(bumps, ['products', 'products'], `${kind} again`)
    }
  })
  await check('an analysis saves no product: it moves nothing', async () => {
    db.prepare("INSERT INTO import_jobs (id, status) VALUES ('j', 'analyzing')").run()
    assert.equal(await dead('analyze'), 1); assert.deepEqual(bumps, [])
  })
  await check('a second delivery that finds nothing to do (cancelled meanwhile) moves the version; a first one, or one that works on, leaves it to the engine', async () => {
    const deliver = async (attempts, answer, kind = 'apply', now = 'cancelled') => {
      db.prepare('DELETE FROM import_jobs').run(); db.prepare("INSERT INTO import_jobs (id, status) VALUES ('j', @now)").run({ now })
      bumps.length = 0; outcome = answer
      const message = { body: { jobId: 'j', kind }, attempts, timestamp: new Date(), acked: 0, ack() { this.acked += 1 }, retry() { throw new Error('retried') } }
      await queue.handleImportQueue({ messages: [message] }, {})
      assert.equal(message.acked, 1)
      return bumps.join()
    }
    assert.equal(await deliver(2, { applied: 0, failed: 0 }), 'products')
    assert.equal(await deliver(1, { applied: 0, failed: 0 }), '')
    for (const now of ['completed', 'awaiting_review', 'failed', 'applying']) assert.equal(await deliver(2, { applied: 0, failed: 0 }, 'apply', now), '', `a late message of a job that is ${now}`)
    assert.equal(await deliver(2, { applied: 3, failed: 0 }), '')
    assert.equal(await deliver(2, undefined, 'analyze'), '')
  })

  const { reapStalledImportJobs } = load('routes/importJobs.ts')
  await check('a silent import is closed and the version moves; a running one and an empty look move nothing', async () => {
    await reapStalledImportJobs({}); assert.deepEqual(bumps, [])
    db.prepare("INSERT INTO import_jobs (id, type, status) VALUES ('live', 'products', 'running')").run()
    await reapStalledImportJobs({}); assert.deepEqual(bumps, []); assert.equal(status('import_jobs', 'live'), 'running')
    db.prepare("INSERT INTO import_jobs (id, type, status, updated_at) VALUES ('dead', 'products', 'applying', @at)").run({ at: OLD })
    await reapStalledImportJobs({}); assert.deepEqual(bumps, ['products']); assert.equal(status('import_jobs', 'dead'), 'failed')
    await reapStalledImportJobs({}); assert.deepEqual(bumps, ['products'], 'the next look finds nothing and moves nothing')
    db.prepare("INSERT INTO import_jobs (id, type, status, updated_at) VALUES ('stopping', 'products', 'cancelling', @at), ('silent', 'products', 'running', @at)").run({ at: OLD })
    await reapStalledImportJobs({}); assert.equal(status('import_jobs', 'stopping'), 'cancelled'); assert.deepEqual(bumps, ['products', 'products'], 'a cancel nobody confirmed too; two jobs, one move')
    db.prepare("INSERT INTO import_jobs (id, type, status, updated_at) VALUES ('unstarted', 'products', 'pending', @at)").run({ at: OLD })
    await reapStalledImportJobs({}); assert.equal(status('import_jobs', 'unstarted'), 'failed'); assert.equal(bumps.length, 2, 'one that never started saved nothing')
  })

  const { reapStalledBulkDeleteJobs } = load('lib/bulkDeleteEngine.ts')
  await check('a silent bulk removal is closed and the version moves; without one nothing moves', async () => {
    db.prepare("INSERT INTO bulk_delete_jobs (id, status) VALUES ('live', 'processing')").run()
    await reapStalledBulkDeleteJobs({}); assert.deepEqual(bumps, [])
    db.prepare("INSERT INTO bulk_delete_jobs (id, status, updated_at) VALUES ('dead', 'processing', @at)").run({ at: OLD })
    await reapStalledBulkDeleteJobs({}); assert.deepEqual(bumps, ['products']); assert.equal(status('bulk_delete_jobs', 'dead'), 'failed')
    await reapStalledBulkDeleteJobs({}); assert.deepEqual(bumps, ['products'], 'the next look finds nothing and moves nothing')
  })
  console.log(`${passed} checks passed.`)
  process.exitCode = 0
}
main().catch((error) => { process.stdout.write('FAIL ' + (error.stack || error) + '\n') })
