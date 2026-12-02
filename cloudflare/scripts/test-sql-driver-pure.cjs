// The SQL driver seam's value rules and error type (cloudflare/src/lib/sql/driver.ts, errors.ts).
// Why: the Worker will run on D1 and on libSQL behind one interface, so what may be bound and what an error carries must be
// decided once, at the edge, and refused loudly rather than stored as something else.
//
// Checks, and the wrong implementation each rejects:
//  1. toSqlValue: booleans become 0/1 (not "true"), safe bigints become numbers, a bigint beyond 2^53 is refused (not rounded),
//     undefined and NaN/Infinity and Date/objects are refused, blobs of every view type become a Uint8Array over the same bytes.
//  2. stmt(): args are converted in order and one bad arg refuses the whole statement.
//  3. SqlError: message is the raw text, code/guardCode/stepIndex/retryable are carried, atStep keeps everything else.
//  4. guardCodeOf: `$[code]` bad-path guards and `RAISE(ABORT,'x')` (SQLITE_CONSTRAINT) give the code; a plain constraint
//     failure, a network error and a syntax error give none.
// Mutation hook: SQL_DRIVER_DIR points the loader at another copy of src/lib/sql.
// Run: node scripts/test-sql-driver-pure.cjs
const assert = require('node:assert/strict')
const { loadSqlDriver } = require('./harness/sql_driver_load.cjs')
const { SqlError, isSqlError, guardCodeOf, toSqlValue, stmt } = loadSqlDriver()

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`PASS ${name}`) }
const refused = (fn, pattern) => assert.throws(fn, (error) => isSqlError(error) && error.code === 'type' && error.retryable === false && pattern.test(error.raw))

check('booleans bind as 0 and 1', () => {
  assert.equal(toSqlValue(true), 1)
  assert.equal(toSqlValue(false), 0)
})

check('null, numbers and text pass through unchanged', () => {
  assert.equal(toSqlValue(null), null)
  assert.equal(toSqlValue(0), 0)
  assert.equal(toSqlValue(-1.5), -1.5)
  assert.equal(toSqlValue(2 ** 60), 2 ** 60)
  assert.equal(toSqlValue('សួស្តី'), 'សួស្តី')
  assert.equal(toSqlValue(''), '')
})

check('a bigint inside the safe range becomes the same integer', () => {
  assert.equal(toSqlValue(0n), 0)
  assert.equal(toSqlValue(-42n), -42)
  assert.equal(toSqlValue(BigInt(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER)
  assert.equal(toSqlValue(BigInt(Number.MIN_SAFE_INTEGER)), Number.MIN_SAFE_INTEGER)
})

check('a bigint beyond 2^53 is refused, not rounded', () => {
  refused(() => toSqlValue(BigInt(Number.MAX_SAFE_INTEGER) + 1n), /bigint/)
  refused(() => toSqlValue(BigInt(Number.MIN_SAFE_INTEGER) - 1n), /bigint/)
  refused(() => toSqlValue(2n ** 63n), /bigint/)
})

check('undefined, NaN, Infinity and unsupported objects are refused', () => {
  refused(() => toSqlValue(undefined), /undefined/)
  refused(() => toSqlValue(NaN), /non-finite/)
  refused(() => toSqlValue(Infinity), /non-finite/)
  refused(() => toSqlValue(-Infinity), /non-finite/)
  refused(() => toSqlValue(new Date()), /Date/)
  refused(() => toSqlValue({ a: 1 }), /Object/)
  refused(() => toSqlValue([1, 2]), /Array/)
  refused(() => toSqlValue(Symbol('x')), /Symbol/)
})

check('blobs of every view type become a Uint8Array over the same bytes', () => {
  const bytes = new Uint8Array([0, 1, 254, 255])
  assert.equal(toSqlValue(bytes), bytes)
  assert.deepEqual([...toSqlValue(bytes.buffer)], [0, 1, 254, 255])
  const wide = new Uint16Array([0x0102, 0xff00])
  assert.deepEqual([...toSqlValue(wide)], [...new Uint8Array(wide.buffer)])
  const slice = new Uint8Array([9, 8, 7, 6, 5]).subarray(1, 4)
  assert.deepEqual([...toSqlValue(slice)], [8, 7, 6])
  assert.ok(toSqlValue(new Uint8Array(0)) instanceof Uint8Array)
})

check('stmt converts args in order and keeps the sql text verbatim', () => {
  const built = stmt('INSERT INTO t(a,b,c,d) VALUES (?,?,?,?)', [true, 7n, null, 'x'])
  assert.deepEqual(built, { sql: 'INSERT INTO t(a,b,c,d) VALUES (?,?,?,?)', args: [1, 7, null, 'x'] })
  assert.deepEqual(stmt('SELECT 1'), { sql: 'SELECT 1', args: [] })
})

check('one bad arg refuses the whole statement', () => {
  refused(() => stmt('SELECT ?,?', [1, undefined]), /undefined/)
})

check('SqlError carries code, guardCode, stepIndex, retryable and the raw text as its message', () => {
  const error = new SqlError({ code: 'guard', retryable: false, raw: 'D1_ERROR: x: SQLITE_CONSTRAINT', guardCode: 'x', stepIndex: 3 })
  assert.ok(error instanceof Error && isSqlError(error))
  assert.equal(error.name, 'SqlError')
  assert.equal(error.message, 'D1_ERROR: x: SQLITE_CONSTRAINT')
  assert.equal(error.raw, error.message)
  assert.deepEqual([error.code, error.guardCode, error.stepIndex, error.retryable], ['guard', 'x', 3, false])
  assert.equal(isSqlError(new Error('x')), false)
  assert.equal(isSqlError(null), false)
})

check('atStep changes only the step index', () => {
  const cause = new Error('inner')
  const base = new SqlError({ code: 'constraint', retryable: false, raw: 'r', guardCode: 'g', cause })
  const moved = base.atStep(5)
  assert.notEqual(moved, base)
  assert.deepEqual([moved.code, moved.retryable, moved.raw, moved.guardCode, moved.stepIndex], ['constraint', false, 'r', 'g', 5])
  assert.equal(moved.cause, cause)
  assert.equal(base.stepIndex, undefined)
})

check('guardCodeOf reads a $[code] bad-path guard in either quote style', () => {
  assert.equal(guardCodeOf("D1_ERROR: bad JSON path: '$[stock_schema_unavailable]': SQLITE_ERROR"), 'stock_schema_unavailable')
  assert.equal(guardCodeOf('bad JSON path: "$[import_maintenance_active]"'), 'import_maintenance_active')
  assert.equal(guardCodeOf("bad JSON path: '$.x'"), undefined)
})

check('guardCodeOf reads a RAISE(ABORT) text only when the engine reports a constraint', () => {
  assert.equal(guardCodeOf('D1_ERROR: stock_transaction_required: SQLITE_CONSTRAINT'), 'stock_transaction_required')
  assert.equal(guardCodeOf('D1_ERROR: Cannot orphan positive branch stock by replacing a received lot: SQLITE_CONSTRAINT'), 'Cannot orphan positive branch stock by replacing a received lot')
  assert.equal(guardCodeOf('D1_ERROR: x: SQLITE_CONSTRAINT [code: 7500]'), 'x')
  assert.equal(guardCodeOf('D1_ERROR: my_guard_code: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)'), 'my_guard_code')
  assert.equal(guardCodeOf('D1_ERROR: lot has immutable transfer provenance: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)'), 'lot has immutable transfer provenance')
  assert.equal(guardCodeOf('stock_transaction_required'), undefined)
})

check('guardCodeOf gives nothing for engine, network and plain constraint messages', () => {
  assert.equal(guardCodeOf('D1_ERROR: UNIQUE constraint failed: a.v: SQLITE_CONSTRAINT'), undefined)
  assert.equal(guardCodeOf('D1_ERROR: UNIQUE constraint failed: a.v: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)'), undefined)
  assert.equal(guardCodeOf('D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)'), undefined)
  assert.equal(guardCodeOf('D1_ERROR: some text: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_CHECK)'), undefined)
  assert.equal(guardCodeOf('D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT'), undefined)
  assert.equal(guardCodeOf('D1_ERROR: Network connection lost: SQLITE_ERROR'), undefined)
  assert.equal(guardCodeOf('D1_ERROR: no such table: zz: SQLITE_ERROR'), undefined)
  assert.equal(guardCodeOf('fetch failed'), undefined)
})

console.log(`\n${passed} checks passed`)
