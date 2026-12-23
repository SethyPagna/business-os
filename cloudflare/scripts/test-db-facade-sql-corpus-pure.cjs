// The facade classes a batch as read-only from its SQL (src/lib/sql/d1Facade.ts isReadOnlySql). It must never do so for a text that
// can change data: on Turso such a batch opens a deferred transaction, and a lost answer would read as safe to repeat.
//
// Checks, and the wrong implementation each rejects:
//  1. Every string and template in src that holds SQL which can change data (by an independent reading: its first word, or a
//     data-changing clause anywhere in it) is classed a write.
//  2. Planted disguises are classed writes: leading comments, a leading WITH, lower case, RETURNING, a writing PRAGMA, a second
//     statement after a semicolon.
//  3. A mutant classifier that looks only at the first keyword is refused by both.
// Run: node scripts/test-db-facade-sql-corpus-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const SRC = path.join(__dirname, '../src')
const loaded = new Map()
function load(rel) {
  if (loaded.has(rel)) return loaded.get(rel).exports
  const mod = { exports: {} }
  loaded.set(rel, mod)
  const js = ts.transpileModule(fs.readFileSync(path.join(SRC, rel), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  new Function('require', 'module', 'exports', js)((id) => (id.startsWith('./') ? load(path.posix.join(path.posix.dirname(rel), `${id.slice(2)}.ts`)) : require(id)), mod, mod.exports)
  return mod.exports
}
const { isReadOnlySql } = load('lib/sql/d1Facade.ts')

/** Every literal of src; a template keeps its written parts, with `?` where a value is spliced in. */
function literals() {
  const out = []
  for (const name of fs.readdirSync(SRC, { recursive: true }).map(String).filter((n) => n.endsWith('.ts'))) {
    const file = ts.createSourceFile(name, fs.readFileSync(path.join(SRC, name), 'utf8'), ts.ScriptTarget.ES2022, true)
    const visit = (node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push({ name, text: node.text })
      else if (ts.isTemplateExpression(node)) out.push({ name, text: node.head.text + node.templateSpans.map((span) => `?${span.literal.text}`).join('') })
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  return out
}

const bare = (text) => text.replace(/'(?:[^']|'')*'|--[^\r\n]*|\/\*[\s\S]*?\*\//g, ' ').trim()
const FIRST = /^(?:insert\s+(?:or\s+\w+\s+)?into|replace\s+into|update\s+(?:or\s+\w+\s+)?[\w"?.]+\s+set|delete\s+from|create|drop|alter\s+table|pragma|vacuum|reindex|attach|detach|begin|commit|rollback|savepoint|release|analyze)\b/i
const CLAUSE = /\b(?:insert\s+(?:or\s+\w+\s+)?into\s+[\w"?.]+|replace\s+into\s+[\w"?.]+|update\s+(?:or\s+\w+\s+)?[\w"?.]+\s+set\s|delete\s+from\s+[\w"?.]+)/i
const changesData = (text) => FIRST.test(bare(text)) || CLAUSE.test(bare(text))

const DISGUISES = [
  '/* note */ DELETE FROM sales WHERE id = 1',
  '-- note\nUPDATE sales SET total_usd = 0',
  'WITH old AS (SELECT id FROM sales) DELETE FROM sales WHERE id IN (SELECT id FROM old)',
  'with x as (select 1) insert into t(v) select * from x',
  '  delete from sales',
  'insert into t(v) values (1) returning *',
  'PRAGMA user_version = 3',
  'SELECT 1; DELETE FROM sales',
  "SELECT ';' AS s; update t set v = 1",
  'WITH a AS (SELECT 1) REPLACE INTO t(id) SELECT * FROM a',
  'VACUUM',
  'explain_nothing',
  '/* a */ DELETE FROM sales /* b */ select 1',
  '-- select\nDELETE FROM sales',
  '/* never closed SELECT 1',
  "/* x */ WITH a AS (SELECT replace(name,'a','b') FROM t) DELETE FROM t",
  'WITH a AS (SELECT 1) REPLACE  INTO t SELECT * FROM a',
]
const READS = ['SELECT 1', "select name FROM products WHERE name = 'delete from x'", 'WITH a AS (SELECT 1) SELECT * FROM a', 'EXPLAIN QUERY PLAN SELECT 1', "SELECT ';' AS s", 'SELECT 1;  ', 'SELECT updated_at, deleted_at FROM sales', '/* note */ SELECT 1', "-- note\n  /* more * stars **/ WITH a AS (SELECT 1) SELECT * FROM a", "WITH a AS (SELECT replace(name,'a','b') AS n FROM t) SELECT * FROM a"]

const misread = (classify, texts) => texts.filter((text) => classify(text))

function main() {
  const all = literals()
  const writing = all.filter((one) => changesData(one.text))
  assert.ok(all.length > 20_000 && writing.length > 400, `${writing.length} data-changing texts among ${all.length} literals`)
  const escaped = writing.filter((one) => isReadOnlySql(one.text))
  assert.deepEqual(escaped.map((one) => `${one.name}: ${one.text.slice(0, 90)}`), [])
  console.log(`PASS all ${writing.length} data-changing SQL texts in src are classed as writes`)

  assert.deepEqual(misread(isReadOnlySql, DISGUISES), [])
  assert.deepEqual(READS.filter((text) => !isReadOnlySql(text)), [], 'plain reads stay reads')
  console.log(`PASS ${DISGUISES.length} disguised writes are classed as writes and ${READS.length} reads as reads`)

  const mutant = (sql) => !/^\s*(?:insert|update|delete|replace)\b/i.test(sql)
  assert.ok(misread(mutant, DISGUISES).length >= 6, 'the disguises refuse a first-keyword classifier')
  assert.ok(writing.some((one) => mutant(one.text)), 'the corpus refuses it too')
  console.log(`PASS a first-keyword classifier is refused (${misread(mutant, DISGUISES).length} disguises, ${writing.filter((one) => mutant(one.text)).length} corpus texts)`)
}

main()
