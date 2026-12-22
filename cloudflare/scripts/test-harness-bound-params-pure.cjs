'use strict'
// The harness must refuse exactly what D1 refuses: a statement that binds more than 100 VALUES.
// lib/db.ts binds one value per distinct @name, so the harness counts with the same tokenizer.
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { openDb, boundParamCount, NAMED_PARAM_TOKENS, D1_MAX_BOUND_PARAMS } = require('./harness/d1compat.cjs')

let failed = 0
const check = (name, run) => {
  try { run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.log(`FAIL ${name}\n     ${error.message}`) }
}

const dbSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'db.ts'), 'utf8')
const bindingSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'sqlBinding.ts'), 'utf8')

check('the harness tokenizer is the one lib/db.ts translate() uses', () => {
  const start = dbSource.indexOf('const translatedSql = sql.replace(')
  assert.ok(start > 0, 'translate() no longer builds translatedSql with sql.replace(')
  const from = dbSource.indexOf('/', start)
  const to = dbSource.indexOf('/g, (match', from)
  assert.ok(to > from, 'translate() regex literal not found')
  assert.strictEqual(dbSource.slice(from + 1, to), NAMED_PARAM_TOKENS.source)
  assert.strictEqual(NAMED_PARAM_TOKENS.flags, 'g')
})

check('translate() still binds one value per distinct name', () => {
  assert.match(dbSource, /let slot = slots\.get\(name\)\s+if \(slot === undefined\) \{\s+values\.push\(/)
  assert.match(dbSource, /return `\?\$\{slot\}`/)
})

check('the limit is the one the Worker uses', () => {
  assert.match(bindingSource, new RegExp(`export const D1_MAX_BOUND_PARAMS = ${D1_MAX_BOUND_PARAMS}\\b`))
  assert.strictEqual(D1_MAX_BOUND_PARAMS, 100)
})

check('a reused name is one bound value; names in strings, quoted identifiers and comments are none', () => {
  assert.strictEqual(boundParamCount('SELECT @a, @a, @b WHERE x = @a', {}), 2)
  assert.strictEqual(boundParamCount("SELECT '@s', \"@d\", `@t`, [@q] -- @line\n/* @block */ FROM t WHERE id = @id", {}), 1)
  assert.strictEqual(boundParamCount("SELECT 'it''s @still' , @real", {}), 1)
  assert.strictEqual(boundParamCount('SELECT ?, ?, ?', [1, 2, 3]), 3)
})

const db = openDb(['CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER)'])
const named = (count, repeat = 1) => {
  const params = {}
  const terms = []
  for (let i = 0; i < count; i += 1) { params[`p${i}`] = i; for (let r = 0; r < repeat; r += 1) terms.push(`(@p${i})`) }
  return { sql: `SELECT sum(column1) AS total FROM (VALUES ${terms.join(', ')})`, params }
}

check('100 distinct names run, 101 are refused', () => {
  const ok = named(100)
  assert.strictEqual(db.prepare(ok.sql).get(ok.params).total, 4950)
  const over = named(101)
  assert.throws(() => db.prepare(over.sql).get(over.params), /too many SQL variables: 101 bound, D1 allows 100/)
})

check('one name used 300 times is one bound value and runs (the product-merge and sale-replay guards rely on it)', () => {
  const many = named(1, 300)
  many.params.p0 = 2
  assert.strictEqual(boundParamCount(many.sql, many.params), 1)
  assert.strictEqual(db.prepare(many.sql).get(many.params).total, 600)
})

check('40 names used 5 times each (200 occurrences) run', () => {
  const wide = named(40, 5)
  assert.strictEqual(db.prepare(wide.sql).get(wide.params).total, 5 * 780)
})

const positionalSql = (count) => `SELECT sum(column1) AS total FROM (VALUES ${Array.from({ length: count }, () => '(?)').join(', ')})`
const positionalValues = (count) => Array.from({ length: count }, (_, i) => i)

check('a positional array is counted by its length: 100 run, 101 are refused', () => {
  assert.strictEqual(db.prepare(positionalSql(100)).get(positionalValues(100)).total, 4950)
  assert.throws(() => db.prepare(positionalSql(101)).get(positionalValues(101)), /too many SQL variables: 101 bound/)
})

check('D1 variadic bind(a, b, c): three values are bound in order, a single scalar is one value, an array or object argument is unchanged', () => {
  assert.deepStrictEqual({ ...db.prepare('SELECT ? AS a, ? AS b, ? AS c').bind(1, 'two', 3).get() }, { a: 1, b: 'two', c: 3 })
  assert.deepStrictEqual({ ...db.prepare('SELECT ? AS a').bind('only').get() }, { a: 'only' })
  assert.deepStrictEqual({ ...db.prepare('SELECT ? AS a, ? AS b').bind([7, 8]).get() }, { a: 7, b: 8 })
  assert.deepStrictEqual({ ...db.prepare('SELECT @x AS x, @y AS y').bind({ x: 5, y: 6, extra: 9 }).get() }, { x: 5, y: 6 })
})

check('a variadic bind is counted by its values: 100 run, 101 are refused', () => {
  const sql = (count) => `SELECT sum(column1) AS total FROM (VALUES ${Array.from({ length: count }, () => '(?)').join(', ')})`
  assert.strictEqual(db.prepare(sql(100)).bind(...positionalValues(100)).get().total, 4950)
  assert.throws(() => db.prepare(sql(101)).bind(...positionalValues(101)).get(), /too many SQL variables: 101 bound, D1 allows 100/)
})

const batchChecks = async () => {
  const over = named(101)
  for (const [name, item] of [['positional', { sql: positionalSql(101), params: positionalValues(101) }], ['named', { sql: over.sql, params: over.params }]]) {
    try {
      await assert.rejects(db.batch([{ sql: 'INSERT INTO t (id, v) VALUES (1, 1)', params: {} }, item]), /too many SQL variables: 101 bound/)
      assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM t').get({}).n, 0, 'the batch must roll back')
      console.log(`PASS a batch refuses a ${name} statement over the limit and rolls back`)
    } catch (error) { failed += 1; console.log(`FAIL a batch refuses a ${name} statement over the limit and rolls back\n     ${error.message}`) }
  }
  const wide = named(40, 5)
  try {
    const [result] = await db.batch([{ sql: wide.sql, params: wide.params }])
    assert.strictEqual(result.results[0].total, 5 * 780)
    console.log('PASS a batch runs a statement with 200 occurrences of 40 names')
  } catch (error) { failed += 1; console.log(`FAIL a batch runs a statement with 200 occurrences of 40 names\n     ${error.message}`) }
}

batchChecks().then(() => {
  if (failed) { console.log(`\n${failed} check(s) FAILED`); process.exit(1) }
  console.log('\nall checks passed')
})
