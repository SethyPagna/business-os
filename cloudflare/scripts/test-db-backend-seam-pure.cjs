// The small rules of the database seam (src/lib/sql/{d1Facade,selectBackend}.ts and the callers that read an unknown outcome).
//
// Checks, and the wrong implementation each rejects:
//  1. A write whose outcome is unknown: the stock transaction answers "retry the same request"; the bulk delete consumer and the
//     stock import rethrow it for redelivery instead of recording a failure; the branch cutover may call again. A D1 error, and a
//     definite libSQL failure, decide as before. Each real condition is read from the source, so reverting one is red.
//  2. lib/db.ts retries a libSQL error only when the driver calls it retryable; the D1 message rules are unchanged.
//  3. The product_batches replace guard refuses on both backends.
//  4. env.DB is one object per env, so the stock-session column probe runs once; a facade per access runs it again.
//  5. No `changes` is compared with anything but zero (libSQL does not count trigger rows as D1 does); a planted one is found.
//  6. A blocked database answers a 503 body of its own; the D1 daily limit answers as before.
// Run: node scripts/test-db-backend-seam-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { bootBackendWorld, ROOT } = require('./harness/db_backend_world.cjs')

const SRC = path.join(ROOT, 'src')
const source = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n')
const transpile = (text) => ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const loaded = new Map()
function load(rel) {
  if (loaded.has(rel)) return loaded.get(rel).exports
  const mod = { exports: {} }
  loaded.set(rel, mod)
  const resolve = (id) => (id === './importMaintenanceFence' ? {} : id.startsWith('.') ? load(path.posix.join(path.posix.dirname(rel), `${id}.ts`)) : require(id))
  new Function('require', 'module', 'exports', transpile(source(rel)))(resolve, mod, mod.exports)
  return mod.exports
}

const { SqlError } = load('lib/sql/errors.ts')
const lost = new SqlError({ code: 'outcome_unknown', retryable: false, raw: 'libsql: the request was sent and no usable answer came back (the wait limit passed); the write may or may not have happened' })
const definite = new SqlError({ code: 'constraint', retryable: false, raw: 'SQLite error: UNIQUE constraint failed: t.v' })
const busy = new SqlError({ code: 'busy', retryable: true, raw: 'SQLite error: database is locked' })
const d1Constraint = new Error('D1_ERROR: UNIQUE constraint failed: t.v: SQLITE_CONSTRAINT')

/** The `if (...) throw error` lines that decide redelivery, as written in the file, joined. */
function rethrowCondition(rel) {
  const lines = source(rel).split('\n').filter((line) => /isRetryableD1Error\(error\)|'outcome_unknown'/.test(line) && /^\s*if \(.*\) throw error(?: \/\/.*)?$/.test(line))
  assert.ok(lines.length >= 1, `${rel}: a rethrow line`)
  const condition = lines.map((line) => `(${line.trim().replace(/^if \(/, '').replace(/\) throw error(?: \/\/.*)?$/, '')})`).join(' || ')
  const names = ['error', 'isRetryableD1Error', 'StockTransactionUnavailableError', 'StockTransactionOutcomeUnknownError', 'isImportMaintenanceFenceError']
  const expression = ts.transpileModule(`(${condition});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText.trim().replace(/;$/, '')
  const run = new Function(...names, `return Boolean(${expression})`)
  const { isRetryableD1Error } = load('lib/db.ts')
  return (error) => run(error, isRetryableD1Error, class {}, class {}, () => false)
}

async function unknownOutcome() {
  const stock = load('lib/stockTransaction.ts')
  const refusalFor = async (error) => {
    const db = { batch: async () => { throw error }, batchOnce: async () => { throw error } }
    const thrown = await stock.executeStockTransaction(db, [{ sql: 'UPDATE x SET y=1' }], 'once').then(() => null, (e) => e)
    return { thrown, refusal: stock.stockTransactionRefusal(thrown) }
  }
  assert.equal((await refusalFor(lost)).refusal?.action, 'retry_same_request', 'stockTransaction.ts')
  for (const error of [definite, d1Constraint, new Error('D1_ERROR: Network connection lost')]) assert.equal((await refusalFor(error)).thrown, error, 'other failures pass through')

  for (const rel of ['lib/bulkDeleteEngine.ts', 'lib/importEngine.ts']) {
    const rethrows = rethrowCondition(rel)
    assert.equal(rethrows(lost), true, `${rel}: an unknown outcome is rethrown`)
    assert.equal(rethrows(definite), false, rel)
    assert.equal(rethrows(d1Constraint), false, rel)
    assert.equal(rethrows(new Error('D1_ERROR: Network connection lost')), true, `${rel}: the D1 rule is kept`)
  }

  // Product merge must stop, not list the case as refused and go on, when its write may have committed.
  const products = source('routes/products.ts')
  const merge = products.slice(products.indexOf('function isProductMergeInfrastructureError'), products.indexOf('function productMergeInterruptionMessage'))
  const mergeModule = { exports: {} }
  new Function('module', transpile(`${merge}\nmodule.exports = isProductMergeInfrastructureError`))(mergeModule)
  const stops = mergeModule.exports
  for (const error of [lost, busy, (await refusalFor(lost)).thrown]) assert.equal(stops(error), true, `merge stops on ${error.code}`)
  assert.equal(stops(definite), false, 'a definite refusal is one case, not an interruption')
  assert.equal(stops(d1Constraint), true, 'the D1 rule is kept')
  assert.equal(stops(new stock.StockTransactionOutcomeUnknownError()), false, 'D1 decides as before')

  const cutover = source('lib/branchCutoverParent.ts')
  const start = cutover.indexOf('const RETRYABLE_D1_ERROR')
  const end = cutover.indexOf('/** An error this code raised before')
  const mod = { exports: {} }
  new Function('module', 'exports', 'BranchCutoverParentOutcomeUnknown', transpile(cutover.slice(start, end)))(mod, mod.exports, class {})
  assert.equal(mod.exports.isBranchCutoverRetryable(lost), true, 'branchCutoverParent.ts')
  assert.equal(mod.exports.isBranchCutoverRetryable(busy), true)
  assert.equal(mod.exports.isBranchCutoverRetryable(definite), false)
  assert.equal(mod.exports.isBranchCutoverRetryable(d1Constraint), false)
  // A platform error on D1 that carries its own retryable field still decides by its text.
  assert.equal(mod.exports.isBranchCutoverRetryable(Object.assign(new Error('D1_ERROR: no such table: x'), { retryable: true })), false, 'F15: D1 decides as before')
}

/** F11: the protocol is a setting, exactly v2 or v3; anything else is refused. F12: missing row counts are said, not silently zero. */
async function protocolAndCounts() {
  const { readDatabaseBackend } = load('lib/sql/selectBackend.ts')
  const env = { DB_BACKEND: 'libsql', TURSO_DB_URL: 'libsql://a-b.turso.io', TURSO_AUTH_TOKEN: 'token' }
  assert.equal(readDatabaseBackend(env).protocol, undefined, 'no setting keeps the driver default')
  for (const protocol of ['v2', 'v3']) assert.equal(readDatabaseBackend({ ...env, TURSO_PROTOCOL: protocol }).protocol, protocol)
  for (const protocol of ['V2', 'v4', '2', ' ']) assert.equal(readDatabaseBackend({ ...env, TURSO_PROTOCOL: protocol }).kind, 'refused', `protocol ${JSON.stringify(protocol)}`)
  assert.match(source('lib/sql/selectBackend.ts'), /protocol: backend\.protocol/, 'the driver is given the protocol')

  const { createD1Facade } = load('lib/sql/d1Facade.ts')
  const answering = (rowsRead) => createD1Facade({ independent: async () => [{ rows: [], meta: { rowsRead, rowsWritten: rowsRead, durationMs: 1, changes: 0, lastRowId: null } }] })
  const warned = []
  const real = console.warn
  console.warn = (...args) => warned.push(args.join(' '))
  try {
    await answering(3).prepare('SELECT 1').all()
    assert.equal(warned.length, 0)
    const silent = answering(null)
    await silent.prepare('SELECT 1').all()
    await silent.prepare('SELECT 1').all()
  } finally {
    console.warn = real
  }
  assert.equal(warned.length, 1, 'F12: missing counts are reported once')
  assert.match(warned[0], /no row counts/)
}

async function retryRule() {
  const { isRetryableD1Error } = load('lib/db.ts')
  assert.equal(isRetryableD1Error(busy), true)
  assert.equal(isRetryableD1Error(new SqlError({ code: 'network', retryable: true, raw: 'libsql: no usable answer came back' })), true)
  assert.equal(isRetryableD1Error(lost), false)
  assert.equal(isRetryableD1Error(new SqlError({ code: 'guard', retryable: false, raw: 'D1_ERROR: x busy' })), false, 'the text does not decide for libSQL')
  assert.equal(isRetryableD1Error(new Error('D1_ERROR: Network connection lost')), true)
  assert.equal(isRetryableD1Error(d1Constraint), false)
}

function replaceGuard() {
  const db = load('lib/db.ts')
  load('lib/sql/selectBackend.ts')
  const turso = db.guardEnvDatabases({ DB_BACKEND: 'libsql', TURSO_DB_URL: 'libsql://a-b.turso.io', TURSO_AUTH_TOKEN: 't', DB: {} })
  const d1 = db.guardEnvDatabases({ DB: { prepare: () => ({}) } })
  for (const env of [turso, d1]) {
    // Joined here so the repository sweep for replacing writes (test-lot-replace-sweep-pure.cjs) does not read it as one.
    assert.throws(() => env.DB.prepare(['INSERT OR REPL', 'ACE INTO product_batches(id) VALUES (1)'].join('')), /replaces a product_batches row/)
    assert.doesNotThrow(() => env.DB.prepare('SELECT 1'))
    assert.equal(env.DB, env.DB, 'one object per env')
  }
  const hook = Symbol.for('business-os.database-backend.v1')
  const registered = globalThis[hook]
  delete globalThis[hook]
  try {
    assert.throws(() => db.guardEnvDatabases({ DB_BACKEND: 'libsql', DB: {} }).DB, /refusing to use D1/, 'a build without the selector never falls back to D1')
  } finally {
    globalThis[hook] = registered
  }
}

async function columnProbes(sources) {
  const world = await bootBackendWorld({ backend: 'turso', sources })
  try {
    const { writeShapes, resetSequence } = require('./read-budget/writes.cjs')
    resetSequence()
    const shape = writeShapes().find((s) => s.id === 'w-stock-session-5-lines')
    for (let i = 0; i < 2; i += 1) {
      const body = await shape.prepare(world)
      const answer = await world.send('POST', '/api/inventory/sessions', body)
      assert.equal(answer.status, 200, answer.text.slice(0, 300))
    }
    return world.server.stats.bodies.filter((body) => JSON.stringify(body).includes('pragma_table_info(t.value)')).length
  } finally {
    world.close()
  }
}

const NONZERO = /(?:\.changes\b|changesOf\([^()]*\))[\s)]*(?:(?:\?\?|\|\|)\s*0[\s)]*)?(?:(?:===|!==|==|!=)\s*(?!0\b|null\b|undefined\b)[\w.'"]+|>(?!=)\s*(?!0\b)[\w.]+|<=\s*(?!0\b)[\w.]+|(?:>=|<(?!=))\s*(?!1\b)[\w.]+)/
const ALLOWED_COMPARISONS = new Set()
const comparisons = (files) => files.flatMap(([name, text]) => text.split('\n').map((line) => [`${name}: ${line.trim()}`, line]).filter(([id, line]) => NONZERO.test(line) && !ALLOWED_COMPARISONS.has(id)).map(([id]) => id))

function changesLint() {
  const files = fs.readdirSync(SRC, { recursive: true }).map(String).filter((n) => n.endsWith('.ts')).map((n) => [n.split(path.sep).join('/'), source(n)])
  assert.ok(files.length > 200)
  assert.deepEqual(comparisons(files), [])
  const planted = ['if (result.meta.changes !== 1) fail()', 'if (Number(r.meta?.changes ?? 0) === ids.length) ok()', 'if (changesOf(results[0]) > 1) ok()']
  assert.equal(comparisons([['planted.ts', planted.join('\n')]]).length, 3, 'positive control')
  assert.deepEqual(comparisons([['fine.ts', 'if (a.meta.changes === 0 || a.meta.changes > 0 || changesOf(r) < 1 || (r.meta?.changes ?? 0) >= 1) x()']]), [])
}

function blockedBody() {
  const limit = load('lib/d1DailyLimit.ts')
  const blocked = new SqlError({ code: 'quota_blocked', retryable: false, raw: 'libsql: the database is blocked (HTTP 403)' })
  assert.equal(limit.databaseBlockedBody(blocked)?.code, 'database_usage_limit')
  assert.equal(limit.databaseBlockedBody(new Error('wrapped', { cause: blocked }))?.code, 'database_usage_limit')
  assert.equal(limit.databaseBlockedBody(definite), null)
  assert.equal(limit.d1DailyLimitBody(blocked), null)
  const daily = new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit.")
  assert.equal(limit.databaseBlockedBody(daily), null)
  assert.equal(limit.d1DailyLimitBody(daily)?.limit, 'read')
  assert.match(source('index.ts'), /const blocked = databaseBlockedBody\(error\)\s*\n\s*if \(blocked\) \{\s*\n\s*announceDatabaseLimit\(c, false\)\s*\n\s*return c\.json\(blocked, 503\)/, 'app.onError answers it')
}

/** F3: a SqlError has a lowercase code like an application refusal, but its text is the database's: it is never stored or shown as one. */
function authoredFailures() {
  const { authoredFailureMessage } = load('lib/failureText.ts')
  assert.equal(authoredFailureMessage(new SqlError({ code: 'unknown', retryable: false, raw: 'a server sentence nobody has seen' })), null)
  assert.equal(authoredFailureMessage(Object.assign(new Error('Stock changed. Reload and try again.'), { code: 'stock_changed' })), 'Stock changed. Reload and try again.')
}

/** Every message the other backend can answer with exists in both languages, word for word in English, and the page restates it. */
function bothLanguages() {
  const pack = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, '..', 'frontend', 'src', 'lang', `${name}.json`), 'utf8'))
  const [en, km] = [pack('en'), pack('km')]
  const restate = fs.readFileSync(path.join(ROOT, '..', 'frontend', 'src', 'api', 'branchRefusalLanguage.ts'), 'utf8')
  const text = load('lib/sql/databaseText.ts')
  const bodies = [load('lib/d1DailyLimit.ts').databaseBlockedBody(new SqlError({ code: 'quota_blocked', retryable: false, raw: 'x' })), load('lib/sql/selectBackend.ts').BACKEND_REFUSED_BODY, text.DATABASE_ERROR_BODY, text.UNKNOWN_OUTCOME_BODY]
  for (const { code, error } of bodies) {
    const key = new RegExp(`\\b${code}: '([a-z_]+)'`).exec(restate)?.[1]
    assert.ok(key, `${code}: restated by the page`)
    assert.equal(en[key], error, `${code}: the English pack holds the Worker's sentence under ${key}`)
    assert.ok(km[key] && /[ក-៿]/.test(km[key]), `${code}: Khmer under ${key}`)
  }
}

async function main() {
  authoredFailures()
  console.log('PASS a database error is never read as an authored failure message')
  bothLanguages()
  console.log('PASS each database message exists in English and Khmer and the page restates it')
  await protocolAndCounts()
  console.log('PASS the protocol setting is v2 or v3 or nothing; missing row counts are reported')
  await unknownOutcome()
  console.log('PASS an unknown outcome is "retry the same request" or redelivery at every place; other errors decide as before')
  await retryRule()
  console.log('PASS libSQL errors are retried only when the driver says retryable; the D1 rules are unchanged')
  replaceGuard()
  console.log('PASS the product_batches replace guard refuses on D1 and Turso; env.DB is one object; no selector means no fallback')
  assert.equal(await columnProbes({}), 1, 'the second stock session used the cached columns')
  const perAccess = { 'lib/sql/selectBackend.ts': source('lib/sql/selectBackend.ts').replace('if (known) return known\n', '') }
  assert.ok(await columnProbes(perAccess) > 1, 'control: a new facade per access probes again')
  console.log('PASS one stable facade fills the column cache once; a facade per access is caught')
  changesLint()
  console.log('PASS no changes count is compared with a non-zero value; a planted one is found')
  blockedBody()
  console.log('PASS a blocked database has its own 503 body and the D1 daily limit is unchanged')
  console.log('\nall checks passed')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
