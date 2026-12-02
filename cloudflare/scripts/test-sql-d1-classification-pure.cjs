// The D1 driver classifies errors exactly as lib/db.ts decides retries today (cloudflare/src/lib/sql/d1Driver.ts).
// Why: the move to a driver seam must not change which failures are retried once, which fail at once and which are shown as a
// quota page. lib/db.ts is not edited in this slice, so the driver reproduces its four patterns and this test pins both.
//
// Checks, and the wrong implementation each rejects:
//  1. Drift: the four pattern literals of lib/db.ts and of the driver are the same text (an edited alternative on one side).
//  2. Corpus: every message below gets db.ts's own isRetryableD1Error answer, the expected answer, and the expected code.
//  3. Equivalence over a generated space of about 37,000 messages built from every alternative of the four patterns, in every
//     order of up to three fragments, with and without the D1 prefix (a precedence swap, or a pattern that matches too much).
//  4. Positive controls: a classifier with the quota and overload decisions swapped, and one that retries every D1_ERROR,
//     are both reported as different from db.ts by the same comparison.
//  5. Raw text survives: the existing text parsers (daily limit, branch cutover, import CPU, guard paths) give the same answer
//     on SqlError.message as on the original string.
//  6. Non-Error throwables are classified from String(value), as db.ts does.
// Mutation hooks: SQL_DRIVER_DIR (another copy of src/lib/sql) and DB_SOURCE (another copy of lib/db.ts).
// Run: node scripts/test-sql-d1-classification-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { loadSqlDriver, sqlDriverDir } = require('./harness/sql_driver_load.cjs')

const SRC = path.join(__dirname, '../src')
const dbFile = process.env.DB_SOURCE || path.join(SRC, 'lib/db.ts')
const dbText = fs.readFileSync(dbFile, 'utf8')
const dbModule = { exports: {} }
new Function('require', 'module', 'exports', ts.transpileModule(dbText, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText)((name) => (name === './importMaintenanceFence' ? {} : require(name)), dbModule, dbModule.exports)
const legacyRetryable = dbModule.exports.isRetryableD1Error
assert.equal(typeof legacyRetryable, 'function', 'db.ts exports isRetryableD1Error')

const { classifyD1Error, isRetryableMessage } = loadSqlDriver()

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`PASS ${name}`) }

const patternLiteral = (text, name) => {
  const match = new RegExp(`(?:const\\s+${name}\\s*=\\s*|\\n\\s*${name}\\s*=\\s*)(\\/.*\\/[a-z]*)\\s*$`, 'm').exec(text)
  assert.ok(match, `${name} literal found`)
  return match[1]
}

check('the four pattern literals are the same text in lib/db.ts and in the driver', () => {
  const driverText = fs.readFileSync(path.join(sqlDriverDir(), 'd1Driver.ts'), 'utf8')
  for (const [legacy, driver] of [
    ['TRANSIENT_D1_ERROR_PATTERN', 'TRANSIENT'],
    ['D1_QUEUE_OVERLOAD_ERROR_PATTERN', 'QUEUE_OVERLOAD'],
    ['D1_QUOTA_EXCEEDED_ERROR_PATTERN', 'QUOTA_EXCEEDED'],
    ['DETERMINISTIC_SQL_ERROR_PATTERN', 'DETERMINISTIC'],
  ]) assert.equal(patternLiteral(driverText, driver), patternLiteral(dbText, legacy), `${driver} = ${legacy}`)
})

const D1 = (text, suffix = 'SQLITE_ERROR') => `D1_ERROR: ${text}: ${suffix}`
const CPU_7429 = 'D1_ERROR: D1 DB exceeded its CPU time limit and was reset. [code: 7429]'
const QUOTA_READ = "D1_ERROR: Your account has exceeded D1's free tier daily row read limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue."
const QUOTA_WRITE = "D1_ERROR: Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue."

// [message, retry once?, code, guardCode]
const CORPUS = [
  ['D1_ERROR: Network connection lost', true, 'outcome_unknown'],
  ['Network connection lost', true, 'outcome_unknown'],
  ['fetch failed', true, 'outcome_unknown'],
  ['read ECONNRESET', true, 'outcome_unknown'],
  ['The operation timed out', true, 'outcome_unknown'],
  ['D1 request timeout', true, 'outcome_unknown'],
  ['connection reset by peer', true, 'outcome_unknown'],
  ['Too many requests', true, 'busy'],
  ['D1_ERROR: database is busy', true, 'busy'],
  ['D1_ERROR: Internal error while starting up D1 DB storage caused object to be reset.', true, 'outcome_unknown'],
  ['Internal error', true, 'outcome_unknown'],
  [D1('something unexpected'), true, 'unknown'],
  [D1('Expression tree is too large (maximum depth 100)'), true, 'too_large'],
  [D1('stock_transaction_required', 'SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)'), true, 'guard', 'stock_transaction_required'],
  [D1('Cannot orphan positive branch stock by replacing a received lot', 'SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)'), true, 'guard', 'Cannot orphan positive branch stock by replacing a received lot'],
  [CPU_7429, false, 'cpu'],
  ['D1 DB exceeded its CPU time limit', false, 'cpu'],
  [D1('D1 DB is overloaded. Requests queued for too long.'), false, 'overloaded'],
  ['Requests queued for too long', false, 'overloaded'],
  [QUOTA_READ, false, 'quota_blocked'],
  [QUOTA_WRITE, false, 'quota_blocked'],
  ["Your account has exceeded D1's maximum account storage limit", false, 'quota_blocked'],
  ['D1_ERROR: Exceeded maximum DB size', false, 'quota_blocked'],
  [D1('too many SQL variables at offset 12'), false, 'too_large'],
  [D1('variable number must be between ?1 and ?100'), false, 'too_large'],
  [D1('no such table: zz'), false, 'syntax_schema'],
  [D1('no such column: zz'), false, 'syntax_schema'],
  [D1('no such function: zz'), false, 'syntax_schema'],
  [D1('near "SELEC": syntax error at offset 0'), false, 'syntax_schema'],
  [D1('ambiguous column name: id'), false, 'syntax_schema'],
  [D1('incomplete input'), false, 'syntax_schema'],
  [D1('UNIQUE constraint failed: a.v', 'SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)'), false, 'constraint'],
  [D1('NOT NULL constraint failed: a.v', 'SQLITE_CONSTRAINT'), false, 'constraint'],
  [D1('CHECK constraint failed: sale_bulk_guards.guard_value = 1', 'SQLITE_CONSTRAINT'), false, 'constraint'],
  [D1('FOREIGN KEY constraint failed', 'SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)'), false, 'constraint'],
  [D1('datatype mismatch'), false, 'type'],
  ["D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'", false, 'type'],
  [D1("bad JSON path: '$[stock_schema_unavailable]'"), false, 'guard', 'stock_schema_unavailable'],
  [D1('bad JSON path: "$[import_maintenance_active]"'), false, 'guard', 'import_maintenance_active'],
  [D1("bad JSON path: '$[product_create_review_conflict]'"), false, 'guard', 'product_create_review_conflict'],
  [D1("bad JSON path: '$.x'"), false, 'syntax_schema'],
  ['Error: boom', false, 'unknown'],
  ['', false, 'unknown'],
  [D1('UNIQUE constraint failed: a.v: network', 'SQLITE_CONSTRAINT'), false, 'constraint'],
  ['D1 DB is overloaded. network timeout busy', false, 'overloaded'],
  [`${QUOTA_READ} network timeout`, false, 'quota_blocked'],
]

check('every corpus message: db.ts answer, expected answer and driver answer agree', () => {
  for (const [message, expectedRetry, expectedCode, expectedGuard] of CORPUS) {
    const label = JSON.stringify(message)
    assert.equal(legacyRetryable(new Error(message)), expectedRetry, `db.ts retry for ${label}`)
    const error = classifyD1Error(new Error(message))
    assert.equal(error.legacyTextRetry, expectedRetry, `driver legacyTextRetry for ${label}`)
    assert.equal(error.code, expectedCode, `driver code for ${label}`)
    assert.equal(error.retryable, expectedCode === 'busy', `a write is retryable only when it certainly did not commit: ${label}`)
    const read = classifyD1Error(new Error(message), undefined, false)
    assert.equal(read.code, expectedCode === 'outcome_unknown' ? 'network' : expectedCode, `driver read code for ${label}`)
    assert.equal(read.retryable, read.code === 'busy' || read.code === 'network', `read retryable for ${label}`)
    assert.equal(read.legacyTextRetry, expectedRetry, `read legacyTextRetry for ${label}`)
    assert.equal(error.guardCode, expectedGuard, `driver guardCode for ${label}`)
    assert.equal(error.raw, message)
    assert.equal(error.message, message)
  }
})

const FRAGMENTS = [
  'network', 'timeout', 'timed out', 'internal error', 'too many requests', 'busy', 'reset', 'ECONNRESET', 'fetch failed', 'D1_ERROR',
  'D1 DB is overloaded', 'Requests queued for too long',
  "Your account has exceeded D1's free tier daily row read limit", "Your account has exceeded D1's free tier daily row write limit",
  "Your account has exceeded D1's maximum account storage limit", 'Exceeded maximum DB size',
  'CPU time limit', 'exceeded its CPU time limit', 'too many SQL variables', 'variable number must be between', 'no such table: t',
  'no such column: c', 'no such function: f', 'constraint failed', 'syntax error', 'datatype mismatch', 'ambiguous column name: x',
  'incomplete input', 'bad JSON path', 'Expression tree is too large', 'SQLITE_CONSTRAINT', 'something else entirely', 'D1_TYPE_ERROR',
]

function sweep(classify) {
  const different = []
  const probe = (message) => {
    if (legacyRetryable(new Error(message)) !== classify(message)) different.push(message)
  }
  for (const a of FRAGMENTS) {
    probe(a)
    probe(D1(a))
    for (const b of FRAGMENTS) {
      probe(`${a} ${b}`)
      for (const c of FRAGMENTS) probe(`${a}: ${b}: ${c}`)
    }
  }
  return { different, size: FRAGMENTS.length * (2 + FRAGMENTS.length * (1 + FRAGMENTS.length)) }
}

check('the driver and db.ts agree on every generated message', () => {
  const { different, size } = sweep((message) => classifyD1Error(new Error(message)).legacyTextRetry)
  assert.ok(size > 30000, `sweep size ${size}`)
  assert.deepEqual(different.slice(0, 5), [])
})

check('isRetryableMessage is the same decision as classifyD1Error().legacyTextRetry', () => {
  const { different } = sweep((message) => isRetryableMessage(message))
  assert.deepEqual(different.slice(0, 5), [])
})

check('positive control: swapped and widened classifiers are caught by the same sweep', () => {
  const overloadOrQuota = /D1 DB is overloaded|Requests queued for too long|Your account has exceeded D1's|Exceeded maximum DB size/i
  const swapped = sweep((message) => (overloadOrQuota.test(message) ? true : classifyD1Error(new Error(message)).legacyTextRetry))
  assert.ok(swapped.different.length > 100, `swapped differs on ${swapped.different.length}`)
  const everyD1Error = sweep((message) => (/D1_ERROR/.test(message) ? true : classifyD1Error(new Error(message)).legacyTextRetry))
  assert.ok(everyD1Error.different.length > 100, `widened differs on ${everyD1Error.different.length}`)
  const inverted = sweep((message) => !classifyD1Error(new Error(message)).legacyTextRetry)
  assert.ok(inverted.different.length > 30000)
})

check('the existing text parsers answer the same on SqlError.message as on the original text', () => {
  const dailyLimit = /exceeded D1.s free tier daily row (read|write) limit/i
  const cutover = /exceeded its CPU time limit|\[code: 7429\]|D1 DB is overloaded|Requests queued for too long|network connection lost|fetch failed|ECONNRESET|timed out|internal error/i
  const importCpu = /CPU time limit|D1_ERROR/i
  const maintenance = /bad JSON path: ['"]\$\[import_maintenance_active\]['"]/i
  const reviewConflict = /bad JSON path: ['"]\$\[product_create_review_conflict\]['"]/i
  const subtotal = /CHECK constraint failed.*(?:sale_bulk_guards|guard_value\s*=\s*1)|sale_bulk_guards\.guard_value/i
  let hits = 0
  for (const [message] of CORPUS) {
    const error = classifyD1Error(new Error(message))
    for (const parser of [dailyLimit, cutover, importCpu, maintenance, reviewConflict, subtotal]) {
      assert.equal(parser.test(error.message), parser.test(message))
      if (parser.test(message)) hits++
    }
    assert.equal(error.message.includes('$[stock_schema_unavailable]'), message.includes('$[stock_schema_unavailable]'))
  }
  assert.ok(hits >= 12, `parsers matched ${hits} corpus messages`)
})

check('the daily-limit page and the cutover job map onto codes a caller can branch on', () => {
  assert.equal(classifyD1Error(new Error(QUOTA_READ)).code, 'quota_blocked')
  assert.equal(classifyD1Error(new Error(QUOTA_WRITE)).code, 'quota_blocked')
  for (const message of [CPU_7429, D1('D1 DB is overloaded'), 'Network connection lost', 'fetch failed', 'ECONNRESET', 'timed out', 'Internal error']) {
    assert.ok(['cpu', 'overloaded', 'outcome_unknown', 'unknown'].includes(classifyD1Error(new Error(message)).code), message)
  }
})

check('non-Error throwables are classified from their text, as db.ts does', () => {
  for (const value of ['fetch failed', 'D1 DB is overloaded', { message: 'x' }, null, undefined, 42]) {
    assert.equal(classifyD1Error(value).legacyTextRetry, legacyRetryable(value), String(value))
    assert.equal(classifyD1Error(value).raw, String(value))
  }
})

check('an existing SqlError passes through, taking a step index only if it has none', () => {
  const error = classifyD1Error(new Error('D1_ERROR: UNIQUE constraint failed: a.v: SQLITE_CONSTRAINT'), 2)
  assert.equal(error.stepIndex, 2)
  assert.equal(classifyD1Error(error), error)
  assert.equal(classifyD1Error(error, 4), error)
  const bare = classifyD1Error(new Error('fetch failed'))
  assert.equal(bare.stepIndex, undefined)
  assert.equal(classifyD1Error(bare, 1).stepIndex, 1)
})

console.log(`\n${passed} checks passed`)
