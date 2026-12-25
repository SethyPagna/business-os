'use strict'
// Companion for ops/queries/contact-name-newly-same.sql: the read-only count of contacts that become "the same name" only
// because of the wider rule. It runs the guard's canonical text on a fixture and asserts every column, and it pins the
// file to the Worker's contactNameSql so the two cannot drift.
// Run (from cloudflare/): node scripts/test-contact-name-newly-same-query-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { DatabaseSync } = require('node:sqlite')
const ts = require('typescript')

const root = path.resolve(__dirname, '../..')
const lib = path.join(__dirname, '..', 'src', 'lib')

function load(file, deps = {}) {
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: file })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', outputText)(mod.exports, (specifier) => deps[specifier] || require(specifier), mod)
  return mod.exports
}

const worker = load(path.join(lib, 'contactDuplicates.ts'), {
  './contactOptions': load(path.join(lib, 'contactOptions.ts')),
  './phone': load(path.join(lib, 'phone.ts')),
  './sqlBinding': load(path.join(lib, 'sqlBinding.ts')),
})

const ZWSP = '\u200B'
const NBSP = '\u00A0'

async function main() {
  const guard = await import(pathToFileURL(path.join(root, 'ops/scripts/ops-sql-guard.mjs')).href)
  const query = guard.loadQuery('contact-name-newly-same')
  assert.equal(query.rules.minRows, 3)
  assert.equal(query.rules.maxRows, 3)
  assert.ok(query.maxRowsRead > 0, 'the read budget is stated')

  const workerRule = worker.contactNameSql('name')
  const file = fs.readFileSync(path.join(root, 'ops/queries/contact-name-newly-same.sql'), 'utf8')
  assert.equal(file.split(workerRule).length - 1, 3, 'all three tables use the Worker\'s contactNameSql text exactly')

  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE suppliers (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, is_anonymous INTEGER);
    CREATE TABLE delivery_contacts (id INTEGER PRIMARY KEY, name TEXT)`)
  const run = () => db.prepare(query.sql).all().map((row) => ({ ...row }))
  const row = (table_name, rows_total, rows_whose_key_changes, groups_same_old_rule, groups_same_new_rule, groups_newly_same, rows_in_newly_same_groups) =>
    ({ table_name, rows_total, rows_whose_key_changes, groups_same_old_rule, groups_same_new_rule, groups_newly_same, rows_in_newly_same_groups })

  assert.deepEqual(run(), [row('suppliers', 0, 0, 0, 0, 0, 0), row('customers', 0, 0, 0, 0, 0, 0), row('delivery_contacts', 0, 0, 0, 0, 0, 0)], 'empty tables still give one row each')

  const fill = (table, names) => {
    const insert = db.prepare(`INSERT INTO ${table} (name) VALUES (?)`)
    for (const name of names) insert.run(name)
  }
  fill('suppliers', [
    'Alpha Co', `Alpha${ZWSP} Co`, // zero-width space: newly same (1 key changes)
    'Beta  Trade', 'Beta Trade', // double space: newly same (1 changes)
    'Gamma Shop', 'Gamma Shop', // identical: same under both
    'Delta', 'DELTA', // letter case: same under both
    '', '', null, null, `${ZWSP}`, // empty, NULL, only invisible (its key changes, to empty): never a group
  ])
  fill('customers', [
    'Sok Dara', `Sok${NBSP}Dara`, // no-break space: newly same (1 changes)
    'Kim', 'Kim', `Ki${ZWSP}m`, // three rows, two old keys, one new key (1 changes)
    'Lone  Name', // changes, but matches nothing
    null,
  ])
  // The Worker's duplicate check leaves anonymous checkout identities out, so these add to nothing.
  db.exec(`INSERT INTO customers (name, is_anonymous) VALUES ('Lone Name', 1), ('Walk  In', 1), ('Walk In', 1)`)
  // A row with the marker stored as 0 is a real customer.
  db.exec("INSERT INTO customers (name, is_anonymous) VALUES ('Real', 0), ('Real', 0)")
  fill('delivery_contacts', ['Vanna', 'vanna', ' Vanna ', `Ra${ZWSP}vy`, 'Ravy', `Ra${ZWSP}vy`])

  assert.deepEqual(run(), [
    row('suppliers', 13, 3, 2, 4, 2, 4),
    row('customers', 9, 3, 2, 3, 2, 5),
    row('delivery_contacts', 6, 2, 2, 2, 1, 3),
  ])
  console.log('PASS test-contact-name-newly-same-query-pure')
}
main().catch((error) => { console.error(error); process.exit(1) })
