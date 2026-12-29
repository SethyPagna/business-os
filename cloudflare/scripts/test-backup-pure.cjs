// Regression tests for src/lib/backup.ts (create / restore / prune), the
// gap flagged in progress.md ("No regression test exists for lib/backup.ts
// -- this project's test coverage has never included backup/restore").
//
// Same approach as the other *-pure.cjs scripts: transpile the REAL source
// (typescript package already in node_modules, no bundler needed) and call
// the actual exported functions -- not a re-implementation of the backup
// logic. backup.ts's only runtime dependency is ./r2 (copyObject/
// listObjects), which is itself pure enough to transpile for real too, so
// nothing backup-specific is stubbed out. What IS stubbed is the D1/R2/KV
// *bindings themselves* (env.DB/env.ASSETS/env.CACHE) -- there's no local
// D1/R2 to run against in this sandbox, so this test provides small
// in-memory fakes that implement exactly the query/operation shapes
// backup.ts actually issues (checked against the real source below), not a
// general SQL engine.
//
// Run: node scripts/test-backup-pure.cjs

const fs = require('fs')
const path = require('path')
const ts = require('typescript')
// These fixtures hold R2 bodies as strings and read the manifest back as text, so the writer runs in its plain (non-gzip) form here:
// the gzip form is covered by test-backup-manifest-gzip-pure.cjs and test-backup-asset-pool-pure.cjs.
globalThis.CompressionStream = undefined
const assert = require('assert')

function transpile(relPath) {
  const sourcePath = path.join(__dirname, '..', 'src', relPath)
  const source = fs.readFileSync(sourcePath, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  })
  return { sourcePath, outputText }
}

const backupSchedule = transpile('lib/backupSchedule.ts')
const backupScheduleModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', backupSchedule.outputText)(
  backupScheduleModuleObj.exports, require, backupScheduleModuleObj, backupSchedule.sourcePath, path.dirname(backupSchedule.sourcePath),
)

const r2 = transpile('lib/r2.ts')
const r2ModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', r2.outputText)(
  r2ModuleObj.exports, require, r2ModuleObj, r2.sourcePath, path.dirname(r2.sourcePath),
)

// backup.ts also imports ./backupRestoreStream (the 10.1 streaming reader).
// Transpile and run it for real too -- restore's correctness depends on it, so
// this test exercises the actual scanner, not a stub.
const restoreStream = transpile('lib/backupRestoreStream.ts')
const restoreStreamModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', restoreStream.outputText)(
  restoreStreamModuleObj.exports, require, restoreStreamModuleObj, restoreStream.sourcePath, path.dirname(restoreStream.sourcePath),
)

// planTier.ts is pure and carries the tier-aware maxAssetsPerBackup this
// test's fixtures are sized against -- real, not stubbed.
const planTier = transpile('lib/planTier.ts')
const planTierModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', planTier.outputText)(
  planTierModuleObj.exports, require, planTierModuleObj, planTier.sourcePath, path.dirname(planTier.sourcePath),
)

// uploadSecurity.ts is the upload gate the restore re-checks files with -- real.
const uploadSecurity = transpile('lib/uploadSecurity.ts')
const uploadSecurityModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', uploadSecurity.outputText)(
  uploadSecurityModuleObj.exports, require, uploadSecurityModuleObj, uploadSecurity.sourcePath, path.dirname(uploadSecurity.sourcePath),
)

function loadAdmission(name, deps = {}) {
  const compiled = transpile('lib/' + name + '.ts')
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', compiled.outputText)(mod.exports, id => {
    if (Object.hasOwn(deps, id)) return deps[id]
    throw new Error('Unmapped admission dependency: ' + id)
  }, mod)
  return mod.exports
}
const stockTransaction = loadAdmission('stockTransaction')
const maintenance = loadAdmission('maintenance', { './stockTransaction': stockTransaction })

const backup = transpile('lib/backup.ts')
const customTableName = transpile('lib/customTableName.ts')
const customTableNameModule = { exports: {} }
new Function('exports', customTableName.outputText)(customTableNameModule.exports)
const Module = require('module')
const originalLoad = Module._load
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === './stockTransaction') return stockTransaction
  if (request === './maintenance') return maintenance
  if (request === './planTier') return planTierModuleObj.exports // real limit tables
  if (request === './productPlan') return { planHasFeature: () => true }
  if (request === './backupSchedule') return backupScheduleModuleObj.exports // real, pure schedule gate
  if (request === './customTableName') return customTableNameModule.exports
  if (request === './r2') return r2ModuleObj.exports // real module, actually exercised
  if (request === './backupRestoreStream') return restoreStreamModuleObj.exports // real scanner
  if (request === './uploadSecurity') return uploadSecurityModuleObj.exports // real upload gate
  return originalLoad.call(this, request, parent, isMain)
}
const backupModuleObj = { exports: {} }
// A restore of a pre-0270 backup loads lib/permissionExtras.ts on demand (a dynamic import); give it the real module and the real
// permissions helpers it reads, since this require outlives the one-off load patch above. Any older set loads lib/restoredRowChanges.ts the same way.
const loadLib = (relPath, requires) => {
  const compiled = transpile(relPath)
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', compiled.outputText)(mod.exports, (id) => requires[id], mod)
  return mod.exports
}
const loadedOnDemand = {
  './permissionExtras': () => loadLib('lib/permissionExtras.ts', { './permissions': loadLib('lib/permissions.ts', { './db': {} }) }),
  './restoredRowChanges': () => loadLib('lib/restoredRowChanges.ts', {}),
}
const backupRequire = (id) => (loadedOnDemand[id] ? loadedOnDemand[id]() : require(id))
new Function('exports', 'require', 'module', '__filename', '__dirname', backup.outputText)(
  backupModuleObj.exports, backupRequire, backupModuleObj, backup.sourcePath, path.dirname(backup.sourcePath),
)
Module._load = originalLoad

const {
  createCloudflareBackup,
  restoreCloudflareBackup,
  pruneCloudflareBackups,
  listCloudflareBackups,
  validateCloudflareBackup,
  selectAssetsToCopy,
  continueCloudflareBackupAssetCopy,
  getCloudflareBackupState,
  linkCloudflareBackupJob,
  storeSystemJob,
  getSystemJob,
  CLOUDFLARE_BACKUP_PREFIX,
  MAX_ASSET_BYTES_PER_BACKUP,
  assetPoolKey,
} = backupModuleObj.exports

// A4: fixtures below seed RELATIVE to the real per-run copy cap, so a
// deliberate future re-base of the constant re-sizes the tests with it
// instead of silently pinning a stale number.
const ASSET_CAP = MAX_ASSET_BYTES_PER_BACKUP
assert.ok(Number.isInteger(ASSET_CAP) && ASSET_CAP > 0, 'MAX_ASSET_BYTES_PER_BACKUP export missing or invalid')

for (const fn of [createCloudflareBackup, restoreCloudflareBackup, pruneCloudflareBackups, listCloudflareBackups, validateCloudflareBackup, selectAssetsToCopy, continueCloudflareBackupAssetCopy, getCloudflareBackupState, linkCloudflareBackupJob, storeSystemJob, getSystemJob]) {
  assert.strictEqual(typeof fn, 'function', 'expected backup.ts export missing -- source may have changed')
}

// ---------------------------------------------------------------------
// Fake D1 -- covers exactly the four query shapes backup.ts issues:
//   SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (json_each(?))  (presentTableNames)
//   PRAGMA table_info("table")                                  (tableColumns)
//   SELECT * FROM "table"                                       (read all rows)
//   SELECT * FROM "table" ORDER BY rowid LIMIT ? OFFSET ?       (paged read)
//   DELETE FROM "table"  /  INSERT INTO "table" (...) VALUES (...) (restore, via .batch)
// ---------------------------------------------------------------------
function makeFakeD1(schema) {
  // schema: { tableName: { columns: string[], rows: Record<string, unknown>[] } }
  function run(sql, values) {
    let m
    if (sql.includes('FROM sqlite_master AS m LEFT JOIN pragma_foreign_key_list(m.name)')) {
      return { all: () => ({ results: Object.keys(schema).map(table_name => ({ table_name, parent_table: null, fk_id: null, fk_seq: null })) }) }
    }
    if (sql.includes('FROM sqlite_master AS m JOIN pragma_table_info(m.name)')) {
      return { all: () => ({ results: Object.entries(schema).flatMap(([table_name, { columns }]) => columns.map((column_name) => ({ table_name, column_name }))) }) }
    }
    if (sql.includes("FROM sqlite_master WHERE type = 'trigger'")) return { all: () => ({ results: [] }) }
    if (sql === "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (SELECT value FROM json_each(?))") {
      const wanted = JSON.parse(values[0])
      return { all: () => ({ results: wanted.filter((name) => schema[name]).map((name) => ({ name })) }) }
    }
    if ((m = sql.match(/^PRAGMA table_info\("([^"]+)"\)$/))) {
      const table = schema[m[1]]
      return { all: () => ({ results: table ? table.columns.map((name) => ({ name })) : [] }) }
    }
    if ((m = sql.match(/^SELECT \* FROM "([^"]+)"$/))) {
      const table = schema[m[1]]
      return { all: () => ({ results: table ? table.rows.slice() : [] }) }
    }
    if ((m = sql.match(/^SELECT MAX\(rowid\) AS upper FROM "([^"]+)"$/))) {
      return { all: () => ({ results: [{ upper: schema[m[1]]?.rows.length || null }] }) }
    }
    if ((m = sql.match(/^SELECT COUNT\(\*\) AS upper FROM "([^"]+)"$/))) {
      return { all: () => ({ results: [{ upper: schema[m[1]]?.rows.length || 0 }] }) }
    }
    if ((m = sql.match(/^SELECT rowid AS "([^"]+)", \* FROM "([^"]+)" WHERE (rowid > \? AND )?rowid <= \? ORDER BY rowid LIMIT \?$/))) {
      const [, alias, tableName, hasAfter] = m
      const [after, upper, limit] = hasAfter ? values : [0, ...values]
      return { all: () => ({ results: (schema[tableName]?.rows || []).slice(after, Math.min(upper, after + limit))
        .map((row, index) => ({ [alias]: after + index + 1, ...row })) }) }
    }
    // Paged read, used by the streamed backup writer. Real paging is what
    // keeps a large table from ever being fully resident, so the fake has
    // to honour LIMIT/OFFSET rather than returning everything -- otherwise
    // a writer that ignored its own paging would still pass here.
    if ((m = sql.match(/^SELECT \* FROM "([^"]+)" ORDER BY rowid LIMIT \? OFFSET \?$/))) {
      const table = schema[m[1]]
      const [limit, offset] = values
      return { all: () => ({ results: table ? table.rows.slice(offset, offset + limit) : [] }) }
    }
    if ((m = sql.match(/^DELETE FROM "([^"]+)"$/))) {
      const table = schema[m[1]]
      return { exec: () => { if (table) table.rows = [] } }
    }
    if ((m = sql.match(/^INSERT INTO "([^"]+)" \(([^)]+)\) VALUES \(([^)]+)\)$/))) {
      const [, tableName, colsRaw] = m
      const cols = colsRaw.split(', ').map((c) => c.replace(/^"|"$/g, ''))
      return {
        exec: () => {
          const table = schema[tableName]
          if (!table) return
          const row = {}
          cols.forEach((col, i) => { row[col] = values[i] })
          table.rows.push(row)
        },
      }
    }
    throw new Error(`fake D1: unrecognized query shape: ${sql}`)
  }

  return {
    prepare(sql) {
      return {
        bind(...values) {
          const bound = run(sql, values)
          return {
            all: async () => (bound.all ? bound.all() : { results: [] }),
            first: async () => (bound.first ? bound.first() : null),
            run: async () => { if (bound.exec) bound.exec(); return { success: true } },
            _exec: () => (bound.exec ? bound.exec() : undefined),
            _all: () => (bound.all ? bound.all() : { results: [] }),
          }
        },
        // .all()/.first()/.run() called directly with no .bind() -- backup.ts's
        // PRAGMA/SELECT * reads and the streaming restore's `DELETE FROM x`.run()
        // use this no-bind shape.
        all: async () => run(sql, []).all ? run(sql, []).all() : { results: [] },
        first: async () => run(sql, []).first ? run(sql, []).first() : null,
        run: async () => { const b = run(sql, []); if (b.exec) b.exec(); return { success: true } },
        _exec: () => { const b = run(sql, []); if (b.exec) b.exec() },
        _all: () => { const b = run(sql, []); return b.all ? b.all() : { results: [] } },
      }
    },
    async batch(statements) {
      // Real D1's batch takes an array of already-bound statement objects
      // (env.DB.prepare(sql).bind(...values)); backup.ts's restore builds
      // exactly that shape. Execute sequentially, same effect as a batch.
      for (const statement of statements) statement._exec()
      return statements.map(statement => ({ success: true, ...statement._all() }))
    },
  }
}

function makeRestoreD1(schema) {
  const Database = require('better-sqlite3')
  const { sqliteD1Call } = require('./harness/sqlite_d1_bindings.cjs')
  const sql = new Database(':memory:')
  const quote = name => '"' + name.replaceAll('"', '""') + '"'
  for (const [name, table] of Object.entries(schema)) {
    sql.exec('CREATE TABLE ' + quote(name) + '(' + table.columns.map(quote).join(',') + ')')
    const insert = sql.prepare('INSERT INTO ' + quote(name) + ' VALUES(' + table.columns.map(() => '?').join(',') + ')')
    for (const row of table.rows) insert.run(...table.columns.map(column => row[column] ?? null))
  }
  sql.exec(`CREATE TABLE system_flags(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    CREATE TABLE import_jobs(id INTEGER PRIMARY KEY,status TEXT,lease_expires_at TEXT);
    CREATE TABLE bulk_delete_jobs(id INTEGER PRIMARY KEY,status TEXT);`)
  sql.prepare('INSERT INTO system_flags(key,value) VALUES(?,?)').run('stock_schema_epoch', stockTransaction.STOCK_SCHEMA_EPOCH)
  const sync = () => {
    for (const [name, table] of Object.entries(schema)) table.rows = sql.prepare('SELECT * FROM ' + quote(name)).all()
  }
  const statement = (text, params = []) => ({
    bind: (...values) => statement(text, values),
    async first() { return sqliteD1Call(sql.prepare(text), 'get', params) || null },
    async all() { return { results: sqliteD1Call(sql.prepare(text), 'all', params) } },
    _exec() {
      const prepared = sql.prepare(text)
      if (prepared.reader) return { success: true, results: sqliteD1Call(prepared, 'all', params) }
      return { success: true, meta: sqliteD1Call(prepared, 'run', params) }
    },
    async run() { const result = this._exec(); sync(); return result },
  })
  return {
    prepare: text => statement(text),
    async batch(statements) {
      const results = sql.transaction(() => statements.map(item => item._exec()))()
      sync()
      return results
    },
  }
}

async function restoreOwned(env, key, onProgress) {
  const ownership = await maintenance.beginMaintenance(env, { backupKey: key, startedBy: 'backup restore fixture' })
  try {
    return await restoreCloudflareBackup(env, key, onProgress, ownership.token)
  } finally {
    assert.strictEqual((await env.DB.prepare("SELECT COUNT(*) n FROM system_flags WHERE key='stock_transaction_permit'").first()).n, 0)
    assert.strictEqual(await maintenance.endMaintenance(env, ownership.token), true)
  }
}

// ---------------------------------------------------------------------
// Fake R2 (env.ASSETS) -- in-memory key/value store covering get/put/
// delete/list(prefix,cursor,limit), matching what r2.ts's helpers and
// backup.ts itself call directly.
// ---------------------------------------------------------------------
// Real R2's get() returns .body as a ReadableStream and .text()/.json() as
// convenience readers; put() accepts a stream OR a string. The streaming
// restore (10.1) reads .body as a stream, and copyObject pipes one object's
// .body straight into put(), so the fake must model both -- otherwise the
// round-trip restore test wouldn't actually exercise the streaming path.
function stringToStream(str) {
  const bytes = new TextEncoder().encode(str)
  return new ReadableStream({
    pull(controller) { controller.enqueue(bytes); controller.close() },
  })
}
async function streamToString(stream) {
  const reader = stream.getReader()
  const chunks = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks).toString('utf8')
}
async function toStoredBody(data) {
  if (data && typeof data.getReader === 'function') return await streamToString(data)
  // The restore writes back the bytes it checked (a Uint8Array).
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return Buffer.from(data instanceof ArrayBuffer ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)).toString('utf8')
  return String(data ?? '')
}

function makeFakeR2(seed = {}) {
  const store = new Map()
  const failGets = new Set()
  const identity = body => ({ etag: require('node:crypto').createHash('sha256').update(body).digest('hex'), version: require('node:crypto').randomUUID() })
  for (const [key, value] of Object.entries(seed)) {
    store.set(key, { ...identity(String(value.body ?? key)), body: value.body ?? key, httpMetadata: value.httpMetadata, customMetadata: value.customMetadata, size: value.size ?? Buffer.byteLength(String(value.body ?? key)), uploaded: value.uploaded ?? new Date() })
  }
  return {
    _store: store,
    _failGets: failGets,
    async get(key, options) {
      if (failGets.has(key)) return null
      const object = store.get(key)
      if (!object) return null
      const metadata = { key, etag: object.etag, version: object.version, size: object.size, httpMetadata: object.httpMetadata, customMetadata: object.customMetadata }
      if (options?.onlyIf?.etagMatches && options.onlyIf.etagMatches !== object.etag) return metadata
      return {
        ...metadata,
        // A fresh stream per get() -- restore reads the manifest twice.
        body: stringToStream(object.body),
        httpMetadata: object.httpMetadata,
        customMetadata: object.customMetadata,
        text: async () => object.body,
        json: async () => JSON.parse(object.body),
      }
    },
    async head(key) {
      const object = store.get(key)
      if (!object) return null
      return { key, size: object.size, uploaded: object.uploaded, httpMetadata: object.httpMetadata, customMetadata: object.customMetadata }
    },
    async put(key, data, opts) {
      const body = await toStoredBody(data)
      store.set(key, { ...identity(body), body, httpMetadata: opts?.httpMetadata, customMetadata: opts?.customMetadata, size: Buffer.byteLength(body), uploaded: new Date() })
    },
    // Multipart support, added when createCloudflareBackup moved off a
    // single put() of one giant JSON string (which was exceeding the
    // Worker's 128MB memory limit on a real catalogue) onto a streamed
    // upload. Parts are concatenated in the order complete() is given
    // them -- the real R2 orders by partNumber, and asserting that here
    // would catch a writer that numbered its parts wrongly.
    async createMultipartUpload(key, opts) {
      const parts = new Map()
      return {
        key,
        uploadId: `upload-${key}`,
        async uploadPart(partNumber, body) {
          // The real writer hands over Uint8Array parts (copied here, as R2
          // would, so a reused buffer could never alias an uploaded part);
          // strings stay accepted because R2 accepts them too.
          if (body instanceof Uint8Array) parts.set(partNumber, Buffer.from(body).toString('utf8'))
          else if (body instanceof ArrayBuffer) parts.set(partNumber, Buffer.from(new Uint8Array(body)).toString('utf8'))
          else parts.set(partNumber, String(body ?? ''))
          return { partNumber, etag: `etag-${partNumber}` }
        },
        async complete(uploaded) {
          const body = uploaded
            .map((part) => part.partNumber)
            .sort((a, b) => a - b)
            .map((n) => parts.get(n) ?? '')
            .join('')
          store.set(key, { ...identity(body), body, httpMetadata: opts?.httpMetadata, customMetadata: opts?.customMetadata, size: Buffer.byteLength(body), uploaded: new Date() })
          return { key, etag: 'etag-complete' }
        },
        async abort() {
          parts.clear()
        },
      }
    },
    async delete(key) {
      for (const item of Array.isArray(key) ? key : [key]) store.delete(item)
    },
    async list({ prefix = '', cursor, limit = 1000 } = {}) {
      const allKeys = [...store.keys()].filter((key) => key.startsWith(prefix)).sort()
      const start = cursor ? allKeys.indexOf(cursor) + 1 : 0
      const page = allKeys.slice(start, start + limit)
      const truncated = start + limit < allKeys.length
      return {
        objects: page.map((key) => ({ key, size: store.get(key).size, etag: store.get(key).etag, uploaded: store.get(key).uploaded, customMetadata: store.get(key).customMetadata })),
        truncated,
        cursor: truncated ? page[page.length - 1] : undefined,
      }
    },
  }
}

// ---------------------------------------------------------------------
// Fake KV (env.CACHE) -- covers the get/put/delete shape the asset-copy
// cursor (getAssetCopyCursor/setAssetCopyCursor) uses. storeSystemJob/
// getSystemJob also use env.CACHE elsewhere in backup.ts but aren't
// exercised by these tests, so list()/expirationTtl aren't needed here.
// ---------------------------------------------------------------------
function makeFakeKV() {
  const store = new Map()
  return {
    _store: store,
    async get(key) { return store.has(key) ? store.get(key) : null },
    async put(key, value) { store.set(key, value) },
    async delete(key) { store.delete(key) },
  }
}

// ---------------------------------------------------------------------
// Fake Queue (env.BACKUP_QUEUE) -- captures .send() calls in memory
// instead of actually driving a separate consumer invocation. Tests that
// need to exercise a full multi-step continuation drive
// continueCloudflareBackupAssetCopy themselves in a loop, reading each
// captured message the way the real handleBackupQueue consumer would.
// ---------------------------------------------------------------------
function makeFakeQueue() {
  const sent = []
  return {
    sent,
    async send(message) { sent.push(message) },
  }
}

let passed = 0
function check(name, fn) {
  try {
    fn()
    console.log('PASS', name)
    passed++
  } catch (e) {
    console.log('FAIL', name, '-', e.message)
    process.exitCode = 1
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    console.log('PASS', name)
    passed++
  } catch (e) {
    console.log('FAIL', name, '-', e.message)
    process.exitCode = 1
  }
}

function makeEnv({ schema, assets, queue }) {
  const env = { DB: makeFakeD1(schema), ASSETS: makeFakeR2(assets), CACHE: makeFakeKV() }
  if (queue) env.BACKUP_QUEUE = queue
  return env
}

async function main() {
  // -- Test 1: create backs up table rows and, under the asset cap,
  // copies every asset's bytes (not just lists keys).
  await checkAsync('createCloudflareBackup backs up table rows and copies asset bytes under the cap', async () => {
    const schema = {
      settings: { columns: ['key', 'value'], rows: [{ key: 'business_name', value: 'Acme' }] },
      branches: { columns: ['id', 'name'], rows: [{ id: 1, name: 'Main' }, { id: 2, name: 'Annex' }] },
    }
    const assets = {
      'uploads/a.png': { body: 'A' },
      'uploads/b.png': { body: 'B' },
      'uploads/c.png': { body: 'C' },
    }
    const env = makeEnv({ schema, assets })
    const result = await createCloudflareBackup(env, 'manual')
    assert.strictEqual(result.summary.tableCount, 2)
    assert.strictEqual(result.summary.rowCount, 3)
    assert.strictEqual(result.summary.assetCount, 3)
    assert.strictEqual(result.summary.assetsBackedUp, 3, 'all 3 assets are under the per-run cap, all should be copied')
    assert.strictEqual(result.summary.assetsSkipped, 0)
    assert.ok(result.key.startsWith(CLOUDFLARE_BACKUP_PREFIX) && result.key.endsWith('.json'))

    const manifestObject = await env.ASSETS.get(result.key)
    const payload = JSON.parse(await manifestObject.text())
    assert.deepStrictEqual(payload.tables.branches.rows, schema.branches.rows)
    assert.strictEqual(payload.r2.copiedKeys.length, 3)
    // Bytes were actually copied into the backup's own assets/ prefix, not
    // just listed -- read one back and confirm it round-trips.
    // Pool layout: the bytes are in the shared asset pool, named by key + etag from the manifest's own asset list.
    const copied = await env.ASSETS.get(assetPoolKey(payload.r2.assets.find((asset) => asset.key === 'uploads/a.png')))
    assert.strictEqual(await copied.text(), 'A')
  })

  // -- Test 2: the free-plan-safe 20-object copy cap is respected --
  // assets beyond it are listed in the manifest but not byte-copied.
  await checkAsync('createCloudflareBackup caps asset byte-copies at the per-run cap and reports the skip count', async () => {
    const schema = { settings: { columns: ['key', 'value'], rows: [] } }
    const assets = {}
    for (let i = 0; i < ASSET_CAP + 25; i++) assets[`uploads/img-${String(i).padStart(4, '0')}.png`] = { body: `img${i}` }
    const env = makeEnv({ schema, assets })
    const result = await createCloudflareBackup(env, 'manual')
    assert.strictEqual(result.summary.assetCount, ASSET_CAP + 25)
    assert.strictEqual(result.summary.assetsBackedUp, ASSET_CAP, 'copy count should be capped at MAX_ASSET_BYTES_PER_BACKUP')
    assert.strictEqual(result.summary.assetsSkipped, 25)
  })

  // -- Test 2b: selectAssetsToCopy (the cursor-resume slicer, unit-tested
  // directly) picks the first N with no cursor, resumes right after the
  // cursor when one is set, and wraps back to the front of the list when
  // the tail doesn't have a full cap's worth left.
  check('selectAssetsToCopy picks the first N when there is no prior cursor', () => {
    const assets = Array.from({ length: 10 }, (_, i) => ({ key: `k${i}` }))
    const picked = selectAssetsToCopy(assets, null, 4)
    assert.deepStrictEqual(picked.map((a) => a.key), ['k0', 'k1', 'k2', 'k3'])
  })
  check('selectAssetsToCopy resumes right after the persisted cursor', () => {
    const assets = Array.from({ length: 10 }, (_, i) => ({ key: `k${i}` }))
    const picked = selectAssetsToCopy(assets, 'k3', 4)
    assert.deepStrictEqual(picked.map((a) => a.key), ['k4', 'k5', 'k6', 'k7'])
  })
  check('selectAssetsToCopy wraps around to the front once the tail runs short of a full cap', () => {
    const assets = Array.from({ length: 10 }, (_, i) => ({ key: `k${i}` }))
    const picked = selectAssetsToCopy(assets, 'k7', 4) // only k8,k9 left in the tail
    assert.deepStrictEqual(picked.map((a) => a.key), ['k8', 'k9', 'k0', 'k1'])
  })
  check('selectAssetsToCopy falls back to the front if the cursor key no longer exists', () => {
    const assets = Array.from({ length: 5 }, (_, i) => ({ key: `k${i}` }))
    const picked = selectAssetsToCopy(assets, 'no-longer-in-the-list', 4)
    assert.deepStrictEqual(picked.map((a) => a.key), ['k0', 'k1', 'k2', 'k3'])
  })

  // -- Test 2c: end-to-end through createCloudflareBackup -- consecutive
  // runs against the same env (same persisted KV cursor) make genuine
  // cumulative progress instead of every run re-copying the same first
  // slice, which is the actual gap this was closing.
  await checkAsync('createCloudflareBackup resumes asset copying across consecutive runs instead of repeating the same first slice', async () => {
    const schema = { settings: { columns: ['key', 'value'], rows: [] } }
    const assets = {}
    for (let i = 0; i < ASSET_CAP + 15; i++) assets[`uploads/img-${String(i).padStart(4, '0')}.png`] = { body: `img${i}` }
    const env = makeEnv({ schema, assets })

    const first = await createCloudflareBackup(env, 'manual')
    assert.strictEqual(first.summary.assetsBackedUp, ASSET_CAP)
    const firstManifest = JSON.parse(await (await env.ASSETS.get(first.key)).text())

    const second = await createCloudflareBackup(env, 'manual')
    // The second run copies the 15 the first one left and holds the whole catalogue: earlier copies count.
    assert.strictEqual(second.summary.assetsBackedUp, ASSET_CAP + 15)
    assert.strictEqual(second.status, 'finalized')
    const secondManifest = JSON.parse(await (await env.ASSETS.get(second.key)).text())
    assert.strictEqual(firstManifest.r2.copiedKeys.length, ASSET_CAP)
    assert.strictEqual(new Set(secondManifest.r2.copiedKeys).size, ASSET_CAP + 15)
  })

  // -- Test 3: restore replaces live table contents with the backup's,
  // and restores whichever asset bytes were actually copied.
  await checkAsync('restoreCloudflareBackup replaces table rows and restores copied asset bytes', async () => {
    const backupSchema = {
      settings: { columns: ['key', 'value'], rows: [{ key: 'business_name', value: 'Acme' }] },
      branches: { columns: ['id', 'name'], rows: [{ id: 1, name: 'Main' }] },
    }
    // An image the upload gate accepts: the restore re-checks what it writes back.
    const backupEnv = makeEnv({ schema: backupSchema, assets: { 'uploads/logo.png': { body: 'GIF89aLOGO' } } })
    const created = await createCloudflareBackup(backupEnv, 'manual')

    // Simulate a live environment that has since diverged: different rows,
    // and the original asset bytes gone (as if re-uploaded/lost).
    const liveSchema = {
      settings: { columns: ['key', 'value'], rows: [{ key: 'business_name', value: 'SOMETHING ELSE' }] },
      branches: { columns: ['id', 'name'], rows: [{ id: 9, name: 'Stale Branch' }] },
    }
    const liveEnv = makeEnv({ schema: liveSchema, assets: {} })
    liveEnv.DB = makeRestoreD1(liveSchema)
    // Restore reads the manifest by key from ASSETS -- reuse backupEnv's
    // stored manifest+copied-asset bytes by copying them into liveEnv's
    // fake R2 store first (stands in for both backups sharing one real
    // bucket in production).
    for (const [key, value] of backupEnv.ASSETS._store) liveEnv.ASSETS._store.set(key, value)

    const restoreResult = await restoreOwned(liveEnv, created.key)
    assert.strictEqual(restoreResult.tables, 2)
    assert.deepStrictEqual(liveSchema.settings.rows, [{ key: 'business_name', value: 'Acme' }])
    assert.deepStrictEqual(liveSchema.branches.rows, [{ id: 1, name: 'Main' }])
    assert.strictEqual(restoreResult.restoredAssets, 1)
    assert.strictEqual((await (await liveEnv.ASSETS.get('uploads/logo.png')).text()), 'GIF89aLOGO', 'asset bytes should be copied back to their original key')
  })

  // -- Test 4: a column the live schema does not have is never dropped in silence.
  await checkAsync('restoreCloudflareBackup refuses a set with a column the live schema does not know, and changes nothing', async () => {
    const backupSchema = {
      settings: { columns: ['key', 'value', 'added_later'], rows: [{ key: 'x', value: 'y', added_later: 'would be lost' }] },
    }
    const backupEnv = makeEnv({ schema: backupSchema, assets: {} })
    const created = await createCloudflareBackup(backupEnv, 'manual')

    // No column of a backup was ever removed (test-restore-across-migrations-pure.cjs), so an unknown one is from a newer version.
    const liveSchema = { settings: { columns: ['key', 'value'], rows: [{ key: 'x', value: 'live' }] } }
    const liveEnv = makeEnv({ schema: liveSchema, assets: {} })
    liveEnv.DB = makeRestoreD1(liveSchema)
    for (const [key, value] of backupEnv.ASSETS._store) liveEnv.ASSETS._store.set(key, value)

    await assert.rejects(() => restoreOwned(liveEnv, created.key), { code: 'restore_newer_version' })
    assert.deepStrictEqual(liveSchema.settings.rows, [{ key: 'x', value: 'live' }])
  })

  // -- Test 5: prune keeps the newest N manifests and deletes the rest,
  // including each removed backup's own copied-asset subfolder (not just
  // its manifest .json).
  await checkAsync('pruneCloudflareBackups keeps the newest N and cleans up removed backups\' asset subfolders', async () => {
    const schema = { settings: { columns: ['key', 'value'], rows: [] } }
    const env = makeEnv({ schema, assets: { 'uploads/x.png': { body: 'X' } } })

    // backup.ts's manifest key includes a to-the-second timestamp
    // (stamp()), so four real-clock calls made back-to-back inside one
    // test would collide on the same key and silently overwrite each
    // other -- not a bug in backup.ts, just a resolution mismatch with a
    // synchronous test loop. Advance the clock by a full second between
    // each call so every backup gets a distinct key, same as it would in
    // production spread over real time.
    const RealDate = Date
    const baseMs = RealDate.now()
    let tick = 0
    class TickedDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) super(baseMs + tick * 1000)
        else super(...args)
      }
      static now() { return baseMs + tick * 1000 }
    }
    global.Date = TickedDate
    const created = []
    try {
      for (let i = 0; i < 4; i++) {
        tick = i
        const result = await createCloudflareBackup(env, 'manual')
        created.push(result)
      }
    } finally {
      global.Date = RealDate
    }

    const before = await listCloudflareBackups(env)
    assert.strictEqual(before.length, 4)

    const { kept, removed } = await pruneCloudflareBackups(env, 2)
    assert.strictEqual(kept.length, 2)
    assert.strictEqual(removed.length, 2)
    // The two oldest (index 0 and 1 in creation order) should be the ones removed.
    const removedKeys = new Set(removed)
    assert.ok(removedKeys.has(created[0].key) && removedKeys.has(created[1].key))
    assert.ok(!removedKeys.has(created[2].key) && !removedKeys.has(created[3].key))

    const after = await listCloudflareBackups(env)
    assert.strictEqual(after.length, 2)

    // Each removed backup's whole folder (sidecar) should be gone too, not just its manifest.
    for (const result of [created[0], created[1]]) {
      const backupName = result.name.replace(/\.json$/, '')
      const folder = `${CLOUDFLARE_BACKUP_PREFIX}${backupName}/`
      const remaining = [...env.ASSETS._store.keys()].filter((key) => key.startsWith(folder))
      assert.strictEqual(remaining.length, 0, `removed backup ${backupName} should have no leftover objects`)
    }
    // The four backups share ONE pooled copy of the asset, and the two kept ones still reference it.
    const pooled = [...env.ASSETS._store.keys()].filter((key) => key.startsWith('backups/asset-pool/'))
    assert.strictEqual(pooled.length, 1, 'one pooled copy serves every backup of an unchanged asset')
    for (const result of [created[2], created[3]]) {
      const state = await getCloudflareBackupState(env, result.name.replace(/\.json$/, ''))
      assert.deepStrictEqual(state.assets.map(assetPoolKey), pooled)
    }
  })

  // -- Test 6: validateCloudflareBackup reports format/summary without
  // touching D1 at all (dry-run/preview use case).
  await checkAsync('validateCloudflareBackup reports summary and restorable flag from the manifest alone', async () => {
    const schema = { settings: { columns: ['key', 'value'], rows: [{ key: 'a', value: 'b' }] } }
    const env = makeEnv({ schema, assets: { 'uploads/x.png': { body: 'X' } } })
    const created = await createCloudflareBackup(env, 'manual')
    const validation = await validateCloudflareBackup(env, created.key)
    assert.strictEqual(validation.restorable, true)
    assert.strictEqual(validation.tables, 1)
    assert.strictEqual(validation.assetsBackedUp, 1)
    assert.strictEqual(validation.assetCount, 1)
  })

  // -- Part 122, Test 7: with no BACKUP_QUEUE bound, createCloudflareBackup
  // takes exactly the pre-existing Part 48 rotating-cursor path -- no
  // assetCopyProgress field, no queue interaction, same summary shape as
  // every test above this point (which all ran with no queue).
  await checkAsync('createCloudflareBackup with no BACKUP_QUEUE bound is unchanged from the pre-Part-122 no-queue path', async () => {
    const schema = { settings: { columns: ['key', 'value'], rows: [] } }
    const assets = {}
    for (let i = 0; i < ASSET_CAP + 25; i++) assets[`uploads/nq-${String(i).padStart(4, '0')}.png`] = { body: `img${i}` }
    const env = makeEnv({ schema, assets }) // no queue option -- env.BACKUP_QUEUE is undefined
    const result = await createCloudflareBackup(env, 'manual')
    assert.strictEqual(result.summary.assetsBackedUp, ASSET_CAP)
    assert.strictEqual(result.summary.assetsSkipped, 25)
    const payload = JSON.parse(await (await env.ASSETS.get(result.key)).text())
    assert.strictEqual(payload.r2.assetCopyProgress, undefined, 'no-queue path should not set assetCopyProgress at all')
  })

  // -- Part 122, Test 8: with BACKUP_QUEUE bound, a run under the cap
  // completes with no continuation enqueued; a run over the cap copies
  // exactly the first slice and enqueues exactly one correct continuation
  // message.
  await checkAsync('createCloudflareBackup with BACKUP_QUEUE bound enqueues a continuation message when assets exceed the cap', async () => {
    const schema = { settings: { columns: ['key', 'value'], rows: [] } }
    const assets = {}
    for (let i = 0; i < ASSET_CAP + 35; i++) assets[`uploads/q-${String(i).padStart(4, '0')}.png`] = { body: `img${i}` }
    const queue = makeFakeQueue()
    const env = makeEnv({ schema, assets, queue })
    const result = await createCloudflareBackup(env, 'manual')
    assert.strictEqual(result.summary.assetsBackedUp, ASSET_CAP)
    assert.strictEqual(result.summary.assetsSkipped, 35)
    assert.strictEqual(queue.sent.length, 1, 'exactly one continuation message should be enqueued')
    assert.deepStrictEqual(queue.sent[0], { kind: 'backup-continue', backupName: result.name.replace(/\.json$/, ''), nextIndex: ASSET_CAP })
    const payload = JSON.parse(await (await env.ASSETS.get(result.key)).text())
    assert.deepStrictEqual(payload.r2.assetCopyProgress, { nextIndex: ASSET_CAP, complete: false })
    const state = await getCloudflareBackupState(env, result.name.replace(/\.json$/, ''))
    assert.strictEqual(state.status, 'copying')
    assert.strictEqual(state.pendingKeys.length, 35)

    // Under-the-cap run: no continuation should be enqueued at all.
    const smallAssets = { 'uploads/one.png': { body: 'X' } }
    const smallQueue = makeFakeQueue()
    const smallEnv = makeEnv({ schema, assets: smallAssets, queue: smallQueue })
    const smallResult = await createCloudflareBackup(smallEnv, 'manual')
    assert.strictEqual(smallQueue.sent.length, 0, 'a run that covers every asset in one pass should not enqueue a continuation')
    const smallPayload = JSON.parse(await (await smallEnv.ASSETS.get(smallResult.key)).text())
    assert.deepStrictEqual(smallPayload.r2.assetCopyProgress, { nextIndex: 1, complete: true })
  })

  // -- Part 122, Test 9: driving a multi-window backup (just under five
  // caps' worth of assets) through repeated continueCloudflareBackupAssetCopy
  // calls the way the real handleBackupQueue consumer would (reading each
  // enqueued message and calling the function again) reaches full coverage
  // and stops re-enqueueing once done -- the core claim this feature makes,
  // exercised end-to-end rather than just at the unit level.
  const BIG_ASSET_COUNT = ASSET_CAP * 4 + 15
  await checkAsync('continueCloudflareBackupAssetCopy driven through a real message loop reaches 100% coverage and stops re-enqueueing', async () => {
    const schema = { settings: { columns: ['key', 'value'], rows: [] } }
    const assets = {}
    for (let i = 0; i < BIG_ASSET_COUNT; i++) assets[`uploads/big-${String(i).padStart(4, '0')}.png`] = { body: `img${i}` }
    const queue = makeFakeQueue()
    const env = makeEnv({ schema, assets, queue })

    const created = await createCloudflareBackup(env, 'manual')
    const backupName = created.name.replace(/\.json$/, '')

    // Drive the queue the way the real consumer would: pop each enqueued
    // message and call continueCloudflareBackupAssetCopy for it, which
    // may itself enqueue further messages, until the queue drains.
    let iterations = 0
    while (queue.sent.length) {
      const message = queue.sent.shift()
      assert.strictEqual(message.kind, 'backup-continue')
      assert.strictEqual(message.backupName, backupName)
      await continueCloudflareBackupAssetCopy(env, message.backupName, message.nextIndex)
      iterations += 1
      assert.ok(iterations < 20, `should not take anywhere near this many continuation steps for ${BIG_ASSET_COUNT} assets at ${ASSET_CAP}/step`)
    }

    const finalPayload = JSON.parse(await (await env.ASSETS.get(created.key)).text())
    const finalState = await getCloudflareBackupState(env, backupName)
    assert.strictEqual(finalState.status, 'finalized')
    assert.strictEqual(finalState.pendingKeys.length, 0)
    assert.strictEqual(finalState.failedKeys.length, 0)
    assert.strictEqual(new Set(finalState.copiedKeys).size, BIG_ASSET_COUNT, 'no duplicate copies, every asset covered exactly once')
    // Every asset's bytes should be genuinely readable back from the
    // backup's own assets/ prefix, not just listed in copiedKeys.
    const lastIndex = BIG_ASSET_COUNT - 1
    const sampleEntry = finalState.assets.find((asset) => asset.key === `uploads/big-${String(lastIndex).padStart(4, '0')}.png`)
    const sample = await env.ASSETS.get(assetPoolKey(sampleEntry))
    assert.strictEqual(await sample.text(), `img${lastIndex}`)
  })

  // -- Part 122, Test 10: a redundant continuation call against an
  // already-complete backup (a duplicate queue delivery, or a stray
  // message that raced a later one) is a safe no-op -- no re-copy, no
  // re-enqueue, manifest unchanged.
  await checkAsync('continueCloudflareBackupAssetCopy on an already-complete backup is a safe no-op', async () => {
    const schema = { settings: { columns: ['key', 'value'], rows: [] } }
    const assets = { 'uploads/only.png': { body: 'ONLY' } }
    const queue = makeFakeQueue()
    const env = makeEnv({ schema, assets, queue })
    const created = await createCloudflareBackup(env, 'manual')
    assert.strictEqual(queue.sent.length, 0, 'single-asset backup should already be complete after the initial run')

    const before = JSON.parse(await (await env.ASSETS.get(created.key)).text())
    assert.strictEqual(before.r2.assetCopyProgress.complete, true)
    const beforeState = await getCloudflareBackupState(env, created.name.replace(/\.json$/, ''))
    assert.strictEqual(beforeState.status, 'finalized')

    const result = await continueCloudflareBackupAssetCopy(env, created.name.replace(/\.json$/, ''), before.r2.assetCopyProgress.nextIndex)
    assert.strictEqual(result.skipped, true)
    assert.strictEqual(result.reason, 'already-complete')
    assert.strictEqual(queue.sent.length, 0, 'no continuation should be enqueued for an already-complete backup')

    const after = JSON.parse(await (await env.ASSETS.get(created.key)).text())
    assert.deepStrictEqual(after, before, 'manifest should be byte-for-byte unchanged by the no-op')
  })

  await checkAsync('an unfinished backup never evicts either finalized backup; finalization prunes to exactly two', async () => {
    const schema = { settings: { columns: ['key', 'value'], rows: [] } }
    const env = makeEnv({ schema, assets: { 'uploads/base.png': { body: 'BASE' } } })
    const RealDate = Date
    const baseMs = RealDate.now()
    let tick = 0
    class TickedDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) super(baseMs + tick * 1000)
        else super(...args)
      }
      static now() { return baseMs + tick * 1000 }
    }
    global.Date = TickedDate
    let first
    let second
    let third
    const queue = makeFakeQueue()
    try {
      first = await createCloudflareBackup(env, 'manual')
      tick = 1
      second = await createCloudflareBackup(env, 'manual')
      // Enough extras that the third backup is genuinely mid-copy (over
      // the per-run cap) when pruning runs -- the whole point of this test.
      for (let i = 0; i < ASSET_CAP + 24; i++) await env.ASSETS.put(`uploads/extra-${String(i).padStart(4, '0')}.png`, `E${i}`)
      env.BACKUP_QUEUE = queue
      tick = 2
      third = await createCloudflareBackup(env, 'manual')

      const before = await pruneCloudflareBackups(env, 2)
      assert.strictEqual(before.kept.length, 2, 'both known-good backups stay retained')
      assert.strictEqual(before.removed.length, 0, 'copying backup cannot evict a finalized backup')
      assert.strictEqual(before.incomplete.length, 1)
      assert.strictEqual(before.incomplete[0].key, third.key)

      while (queue.sent.length) {
        const message = queue.sent.shift()
        tick += 1
        await continueCloudflareBackupAssetCopy(env, message.backupName, message.nextIndex)
      }
    } finally {
      global.Date = RealDate
    }

    const after = await listCloudflareBackups(env)
    assert.strictEqual(after.length, 2)
    assert.ok(after.every((item) => item.finalized), 'retained sets must all be finalized')
    assert.ok(after.some((item) => item.key === second.key))
    assert.ok(after.some((item) => item.key === third.key))
    assert.ok(!after.some((item) => item.key === first.key), 'oldest finalized set is removed only after replacement finalizes')
  })

  await checkAsync('a repeatedly missing asset marks the backup failed after three bounded attempts', async () => {
    const schema = { settings: { columns: ['key', 'value'], rows: [] } }
    const assets = { 'uploads/00-fail.png': { body: 'FAIL' } }
    for (let i = 0; i < 20; i++) assets[`uploads/ok-${String(i).padStart(2, '0')}.png`] = { body: `OK${i}` }
    const queue = makeFakeQueue()
    const env = makeEnv({ schema, assets, queue })
    env.ASSETS._failGets.add('uploads/00-fail.png')

    const created = await createCloudflareBackup(env, 'manual')
    let iterations = 0
    while (queue.sent.length) {
      const message = queue.sent.shift()
      await continueCloudflareBackupAssetCopy(env, message.backupName, message.nextIndex)
      iterations += 1
      assert.ok(iterations < 10, 'a permanent failure must not requeue forever')
    }

    const backupName = created.name.replace(/\.json$/, '')
    const state = await getCloudflareBackupState(env, backupName)
    assert.strictEqual(state.status, 'failed')
    assert.deepStrictEqual(state.failedKeys, ['uploads/00-fail.png'])
    assert.strictEqual(state.attempts['uploads/00-fail.png'], 3)
    const validation = await validateCloudflareBackup(env, created.key)
    assert.strictEqual(validation.restorable, true, 'a restore puts the rows back and reports the missing picture, so the dry run may not say otherwise')
    assert.strictEqual(validation.failedAssets, 1)
  })

  await checkAsync('a linked manual-backup job moves from visible running progress to completed at finalization', async () => {
    const schema = { settings: { columns: ['key', 'value'], rows: [] } }
    const assets = {}
    // Cap + 25 so the first run genuinely leaves a mid-copy 'running'
    // state behind (with cap 100 the ratio is exactly 80% -- if a future
    // cap re-base makes the percentage non-integer, re-derive the
    // expected progress from however lib/backup.ts rounds it).
    for (let i = 0; i < ASSET_CAP + 25; i++) assets[`uploads/job-${String(i).padStart(4, '0')}.png`] = { body: `J${i}` }
    const queue = makeFakeQueue()
    const env = makeEnv({ schema, assets, queue })
    const created = await createCloudflareBackup(env, 'manual')
    const seeded = await storeSystemJob(env, {
      id: 'job-1',
      status: 'running',
      progress: 0,
      message: 'starting',
      updated_at: '2000-01-01T00:00:00.000Z',
    })
    assert.notStrictEqual(seeded.updated_at, '2000-01-01T00:00:00.000Z', 'system jobs must receive a fresh server timestamp')
    await linkCloudflareBackupJob(env, created.name.replace(/\.json$/, ''), 'job-1')

    const running = await getSystemJob(env, 'job-1')
    assert.strictEqual(running.status, 'running')
    assert.strictEqual(running.progress, Math.round((ASSET_CAP / (ASSET_CAP + 25)) * 100))
    assert.match(running.message, new RegExp(`${ASSET_CAP}/${ASSET_CAP + 25}`))

    while (queue.sent.length) {
      const message = queue.sent.shift()
      await continueCloudflareBackupAssetCopy(env, message.backupName, message.nextIndex)
    }
    const completed = await getSystemJob(env, 'job-1')
    assert.strictEqual(completed.status, 'completed')
    assert.strictEqual(completed.progress, 100)
    assert.ok(completed.finished_at)
  })

  console.log(`\n${passed} check(s) passed.`)
}

main().catch((e) => {
  console.error('FATAL', e)
  process.exitCode = 1
})
