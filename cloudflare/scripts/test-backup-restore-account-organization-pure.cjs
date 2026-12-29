'use strict'
// Restoring a backup taken before migration 0336 brings accounts back with organization_id NULL. lib/backup.ts therefore runs the same two guarded
// statements as the migration right after the rows are inserted. This pins (1) the statements equal the migration's, (2) they do the work on a restored
// NULL-organisation account and leave other accounts alone, with one organisation only, (3) the restore calls them for an old backup, after the inserts, before assets.
//
// Run: node scripts/test-backup-restore-account-organization-pure.cjs
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const ts = require('typescript')
const { DatabaseSync } = require('node:sqlite')

const root = path.join(__dirname, '..')
const backupSource = fs.readFileSync(path.join(root, 'src', 'lib', 'backup.ts'), 'utf8').replace(/\r\n/g, '\n')
const migration = fs.readFileSync(path.join(root, 'migrations', '0336_accounts_get_the_one_organization.sql'), 'utf8').replace(/\r\n/g, '\n')
const normalize = (text) => text.replace(/\s+/g, ' ').trim()

const block = backupSource.slice(backupSource.indexOf('export const ACCOUNT_ORGANIZATION_MIGRATION'), backupSource.indexOf('async function assignRestoredAccountsOrganization'))
const { ACCOUNT_ORGANIZATION_MIGRATION, RESTORED_ACCOUNT_ORGANIZATION_SQL } = (() => {
  const out = ts.transpileModule(`${block}\nmodule.exports = { ACCOUNT_ORGANIZATION_MIGRATION, RESTORED_ACCOUNT_ORGANIZATION_SQL }`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  new Function('module', 'exports', out)(mod, mod.exports)
  return mod.exports
})()

let passed = 0
const check = (name, run) => { run(); passed++; console.log(`PASS ${name}`) }

check('the restore statements are the migration statements, word for word', () => {
  assert.equal(ACCOUNT_ORGANIZATION_MIGRATION, 336)
  assert.equal(RESTORED_ACCOUNT_ORGANIZATION_SQL.length, 2)
  for (const statement of RESTORED_ACCOUNT_ORGANIZATION_SQL) assert.ok(normalize(migration).includes(normalize(statement)), statement.slice(0, 50))
})

function world(organizations) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE organizations(id INTEGER PRIMARY KEY);
    CREATE TABLE organization_groups(id INTEGER PRIMARY KEY, organization_id INTEGER, is_default INTEGER, is_active INTEGER);
    CREATE TABLE users(id INTEGER PRIMARY KEY, organization_id INTEGER, organization_group_id INTEGER);`)
  for (const id of organizations) db.exec(`INSERT INTO organizations(id) VALUES(${id})`)
  db.exec(`INSERT INTO organization_groups VALUES(5,1,0,1),(6,1,1,1),(7,2,1,1)`)
  db.exec(`INSERT INTO users VALUES(1,NULL,NULL),(2,1,5),(3,NULL,6)`)
  return db
}
const users = (db) => db.prepare('SELECT id, organization_id AS o, organization_group_id AS g FROM users ORDER BY id').all().map((row) => ({ ...row }))

check('a restored account with no organisation gets the one organisation and its default group; the others keep theirs', () => {
  const db = world([1])
  for (const statement of RESTORED_ACCOUNT_ORGANIZATION_SQL) db.exec(statement)
  assert.deepEqual(users(db), [{ id: 1, o: 1, g: 6 }, { id: 2, o: 1, g: 5 }, { id: 3, o: 1, g: 6 }])
  for (const statement of RESTORED_ACCOUNT_ORGANIZATION_SQL) db.exec(statement)
  assert.deepEqual(users(db), [{ id: 1, o: 1, g: 6 }, { id: 2, o: 1, g: 5 }, { id: 3, o: 1, g: 6 }], 'running twice changes nothing')
})

check('with two organisations, or none, nothing is guessed', () => {
  for (const organizations of [[1, 2], []]) {
    const db = world(organizations)
    for (const statement of RESTORED_ACCOUNT_ORGANIZATION_SQL) db.exec(statement)
    assert.deepEqual(users(db), [{ id: 1, o: null, g: null }, { id: 2, o: 1, g: 5 }, { id: 3, o: null, g: 6 }])
  }
})

check('the restore runs them only for a backup older than 0336, after the last insert flush and before the assets', () => {
  assert.match(backupSource, /orderedTables\.includes\('users'\) && \(backupMigrationNumber == null \|\| backupMigrationNumber < ACCOUNT_ORGANIZATION_MIGRATION\)\) \{\n\s+await assignRestoredAccountsOrganization\(env, restoreToken \|\| '', source\)/)
  const call = backupSource.indexOf('await assignRestoredAccountsOrganization(env, restoreToken')
  // The row loop's closing flush, at the function's own indentation.
  const flush = backupSource.lastIndexOf('\n    await flush()\n', call)
  const assets = backupSource.indexOf("await onProgress?.({ phase: 'assets' })", call)
  assert.ok(flush > 0 && call > flush && assets > call)
})

console.log(`${passed} groups passed`)
