'use strict'
// A row can stand in a shop and still be refused when it is inserted again: an UPDATE is checked by other rules than an INSERT. A restore inserts every row
// after it has emptied the tables, so such a rule must rest during a restore, or be known here with the reason why it cannot stop one.
//   1. Every rule that can refuse an INSERT into a backed-up table: it rests (maintenance mode 'restore'), or it wants the permit a restore has, or it is in KNOWN.
//   2. 0348_insert_guards_rest_in_a_restore.sql changes nothing but that rest.
//   3. ops/queries/insert-guard-counts.sql counts the rows each rule that does not rest would refuse, written from the updates. After a new rule: run this with --write.
//   4. No update since 0324 makes a rule stricter for the columns an older backup already has (UNIQUE, CHECK, NOT NULL, foreign keys): or it is in STRICTER.
//   5. The tables that point at themselves are the two the restore defers the check for.
// Run (from cloudflare/): node scripts/test-restore-asks-every-guard-pure.cjs [--write]
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const root = path.resolve(__dirname, '..'), MIGRATIONS = path.join(root, 'migrations')
const QUERY = path.join(root, '..', 'ops', 'queries', 'insert-guard-counts.sql')

const SWITCHED_OFF = 'stock on what is switched off: the set is read for it before anything is touched (lib/backup.ts refuseSwitchedOffStock)'
const CANNOT = 'looks for stock of the received date, and that stock is inserted after the received dates'
const ASKED = 'speaks of the new row alone: asked about every row of the set before anything is touched (lib/backup.ts askInsertGuards)'
const KNOWN = {
  product_insert_stock_0242: SWITCHED_OFF, branch_stock_insert_active_0242: SWITCHED_OFF, batch_stock_insert_active_0242: SWITCHED_OFF,
  damaged_stock_insert_active_0242: SWITCHED_OFF, positive_lot_require_active_insert_0154: SWITCHED_OFF,
  batch_product_insert_active_0242: CANNOT, positive_lot_reject_inactive_insert_0154: CANNOT,
  shift_cancel_validate_insert: ASKED, shift_reopen_root_has_no_provenance: ASKED,
}
/** A rule an update made stricter for old columns -> what the restore of an older backup does about it. */
const STRICTER = {}

const source = fs.readFileSync(path.join(root, 'src', 'lib', 'backup.ts'), 'utf8')
const BACKUP_TABLES = [...source.match(/export const BACKUP_TABLES = \[([\s\S]*?)\] as const/)[1].replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((match) => match[1])
const flat = (text) => text.replace(/\s+/g, ' ').trim()

const db = new DatabaseSync(':memory:')
const all = (sql, ...values) => db.prepare(sql).all(...values)
const apply = (name) => { db.exec('PRAGMA foreign_keys = OFF'); db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8')) }

/** Every rule of the backed-up tables besides the triggers: text -> the columns it speaks of. */
function rules() {
  const found = new Map()
  for (const table of BACKUP_TABLES) {
    const sql = all("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", table)[0]?.sql
    if (!sql) continue
    const columns = all(`PRAGMA table_info("${table}")`)
    const add = (text, names) => found.set(`${table}: ${flat(text)}`, { table, names })
    for (const { name, notnull, dflt_value: preset } of columns) if (notnull && preset === null) add(`${name} NOT NULL without a default`, [name])
    for (const { name: index, unique } of all(`PRAGMA index_list("${table}")`)) if (unique) {
      const text = all("SELECT sql FROM sqlite_master WHERE type='index' AND name=?", index)[0]?.sql ?? ''
      const names = all(`PRAGMA index_info("${index}")`).map((column) => column.name)
      add(`UNIQUE ${names.map((name) => name ?? 'expression').join(',')} ${/\bWHERE\b.*$/is.exec(text)?.[0] ?? ''}`, names.includes(null) ? columns.map((column) => column.name).filter((name) => new RegExp(`\\b${name}\\b`).test(text.slice(text.indexOf('(')))) : names)
    }
    for (const { from, table: parent, to } of all(`PRAGMA foreign_key_list("${table}")`)) add(`${from} REFERENCES ${parent}(${to ?? ''})`, [from])
    for (const start of [...sql.matchAll(/\bCHECK\s*\(/gi)].map((match) => match.index + match[0].length)) {
      let depth = 1, end = start
      while (depth) { const letter = sql[end++]; if (letter === '(') depth += 1; else if (letter === ')') depth -= 1 }
      const text = sql.slice(start, end - 1)
      add(`CHECK ${text}`, columns.map((column) => column.name).filter((name) => new RegExp(`\\b${name}\\b`).test(text)))
    }
  }
  return found
}

const names = fs.readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()
const BASE = 324, CONTROL = 321
/** Rules for columns the shop had at `since` already, and that did not hold then. */
const newRules = (since) => [...rules()].filter(([text, { table, names: spokenOf }]) => {
  const old = since.columns.get(table)
  return !since.rules.has(text) && old.size && spokenOf.length && spokenOf.every((name) => old.has(name))
}).map(([text]) => text).sort()
const snapshot = () => ({ rules: rules(), columns: new Map(BACKUP_TABLES.map((table) => [table, new Set(all(`PRAGMA table_info("${table}")`).map((column) => column.name))])) })
let before = null, control = null, triggers0347 = null
const triggersOf = () => new Map(all("SELECT name, sql FROM sqlite_master WHERE type='trigger'").map(({ name, sql }) => [name, flat(sql).replace(/\(ABORT, ?/g, '(ABORT, ')]))
for (const name of names) {
  const number = Number(name.slice(0, 4))
  if (number >= CONTROL && !control) control = snapshot()
  if (number >= BASE && !before) before = snapshot()
  if (number === 348) triggers0347 = triggersOf()
  apply(name)
  if (number === 348) {
    const now = triggersOf(), changed = [...now].filter(([trigger, sql]) => triggers0347.get(trigger) !== sql)
    assert.deepEqual(changed.map(([trigger]) => trigger).sort(), ['product_cost_review_insert_guard_0255', 'returns_money_precision_insert', 'sales_money_precision_insert'])
    const rest = " AND NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND json_extract(value, '$.mode') = 'restore')"
    for (const [trigger, sql] of changed) assert.equal(sql.replace(rest, ''), triggers0347.get(trigger), `${trigger}: only the rest is new`)
    assert.equal(now.size, triggers0347.size)
  }
}
assert(triggers0347, '0348 is among the updates')
console.log('PASS 0348 adds the rest to three rules, word for word, and touches no other')

// 1. every rule on an INSERT
const counted = []
for (const { name, table, sql } of all("SELECT name, tbl_name AS 'table', sql FROM sqlite_master WHERE type='trigger' ORDER BY tbl_name, name")) {
  if (!BACKUP_TABLES.includes(table) || !/\b(BEFORE|AFTER)\s+INSERT\b/i.test(sql) || !/\bRAISE\s*\(/i.test(sql)) continue
  if (/'restore'/.test(sql) || /stock_transaction_permit/.test(sql)) { assert(!KNOWN[name], `${name} rests now: take it out of KNOWN`); continue }
  assert(KNOWN[name], `${name} on ${table} refuses an INSERT also while a backup is restored. Let it rest like 0348 does (AND NOT EXISTS … mode = 'restore'), or put it into KNOWN with the reason why no row of a shop can meet it.`)
  const [, when, body] = /\bWHEN\b([\s\S]*?)\bBEGIN\b([\s\S]*)\bEND\s*$/i.exec(sql)
  const only = /^SELECT RAISE\s*\(\s*ABORT\s*,\s*'[^']*'\s*\)\s*(?:WHERE ([\s\S]*?))?;$/i.exec(flat(body))
  assert(only, `${name}: a form this test cannot turn into a count`)
  assert.equal(KNOWN[name] === ASKED, !only[1] && !/\b(FROM|JOIN)\b/i.test(when), `${name}: asked by the reader exactly when it speaks of the new row alone`)
  counted.push([name, `(SELECT COUNT(*) FROM ${table} AS NEW WHERE (${flat(when)})${only[1] ? ` AND (${only[1]})` : ''})`])
}
assert.deepEqual(counted.map(([name]) => name).sort(), Object.keys(KNOWN).sort(), 'KNOWN names only rules that exist')
console.log(`PASS ${counted.length} rules on an INSERT do not rest in a restore, each known with its reason`)

// 5. tables that point at themselves
const selfPointing = BACKUP_TABLES.flatMap((table) => all(`PRAGMA foreign_key_list("${table}")`).filter((key) => key.table === table).map((key) => `${table}.${key.from}`))
assert.deepEqual(selfPointing.sort(), ['branches.successor_branch_id', 'shift_sessions.parent_shift_id'])
assert.match(source, /reference\.parent_table === reference\.table_name/, 'the restore finds them itself')
for (const key of selfPointing) { const [table, column] = key.split('.'); counted.push([`${table}_${column}_higher`, `(SELECT COUNT(*) FROM ${table} WHERE ${column} > id)`]) }
console.log('PASS two tables point at themselves; the restore waits with that check until all their rows are in')

// 3. the query file
assert(counted.length <= 16, 'D1 lets a function have 32 arguments: cut the query in two')
const query = `-- insert-guard-counts: one row per rule (name, n). Every n should be 0; send any other to whoever keeps the backups before a release.\n-- Written by cloudflare/scripts/test-restore-asks-every-guard-pure.cjs --write. Reads products, stock, received dates, damaged stock, shifts and branches once each; writes nothing.\n-- ops:min-rows 1\n-- ops:max-rows 60\n-- ops:max-rows-read 4000000\nSELECT j.key AS name, j.value AS n FROM json_each(json_object(\n${counted.map(([name, count]) => `  '${name}', ${count}`).join(',\n')}\n)) AS j;\n`
if (process.argv.includes('--write')) fs.writeFileSync(QUERY, query)
assert.equal(fs.readFileSync(QUERY, 'utf8').replace(/\r\n/g, '\n'), query, 'ops/queries/insert-guard-counts.sql is not what the updates say: run this test with --write')
assert.deepEqual(all(query).map(({ name, n }) => [name, n]), counted.map(([name]) => [name, 0]))
db.exec(`PRAGMA foreign_keys = OFF; INSERT INTO branches(id, name, is_active, is_default, successor_branch_id) VALUES (901, 'closed', 0, 0, 902), (902, 'open', 1, 0, NULL)`)
assert.equal(all(query).find((row) => row.name === 'branches_successor_branch_id_higher').n, 1, 'control: a row that meets a rule is counted')
console.log(`PASS the query file counts ${counted.length} rules, as the updates have them`)

// 4. nothing stricter for what an older backup already holds
assert.deepEqual(newRules(control).filter((text) => /UNIQUE phone\b/.test(text)).length, 1, 'control: 0321 gave a telephone number to one website account only, and that is found')
assert.deepEqual(newRules(before), Object.keys(STRICTER).sort(), 'an update made a rule stricter for columns an older backup already has: such a backup could stop half-way. Say in STRICTER what the restore does about it.')
console.log(`PASS no update since 0${BASE} made a UNIQUE, CHECK, NOT NULL or foreign key rule stricter for a column an older backup has`)
