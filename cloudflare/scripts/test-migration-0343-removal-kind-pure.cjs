'use strict'
// Pins migration 0343 on the REAL migration chain: three nullable columns, and the old removals sorted by the words in their own reason.
// Nothing but the new column changes, an unclear reason stays empty, and the census that is read before the release counts exactly what the file writes.
// Run (from cloudflare/): node scripts/test-migration-0343-removal-kind-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { DatabaseSync } = require('node:sqlite')

const directory = path.join(__dirname, '../migrations')
const migration = '0343_removal_kind.sql'
const sql = fs.readFileSync(path.join(directory, migration), 'utf8')
const census = fs.readFileSync(path.join(__dirname, '../../ops/queries/old-removal-reasons-census.sql'), 'utf8')
const files = fs.readdirSync(directory).filter((file) => file.endsWith('.sql') && file < migration).sort()
const chain = () => { const db = new DatabaseSync(':memory:'); for (const file of files) db.exec(fs.readFileSync(path.join(directory, file), 'utf8')); return db }

const losses = { exports: {} }
new Function('exports', 'module', 'require', ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/lib/removalLosses.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(losses.exports, losses, require)

let passed = 0
const check = (name, run) => { run(); passed++; console.log(`PASS ${name}`) }

// reason -> what the row gets. The second block holds the words that only look like a match.
const REASONS = [
  ['Broken bottle', 'broken'], ['damaged in the box (Set to 4)', 'broken'], ['EXPIRED', 'broken'], ['Expired: 2 pcs', 'broken'], ['Inventory check: broken', 'broken'],
  ['Expired stock', 'broken'], ['Defective / Damaged', 'broken'], ['ខូច', 'broken'], ['ផុតកំណត់', 'broken'], ['ផលិតផលផុតកំណត់', 'broken'], ['ការរាប់ស្តុក: បែក', 'broken'], ['sample was broken', 'broken'],
  ['Lost', 'lost'], ['loss of stock', 'lost'], ['2 missing', 'lost'], ['បាត់ ២', 'lost'], ['missing after the count', 'lost'],
  ['Mistake', 'lost'], ['wrong product scanned', 'lost'], ['ច្រឡំ', 'lost'],
  ['Stock count', 'count'], ['Inventory check approved: counted 4', 'count'], ['Quantity correction (received date #12)', 'count'], ['counted wrong', 'count'], ['mistake, corrected', 'count'], ['រាប់ឡើងវិញ', 'count'],

  ['lip gloss', null], ['discount item', null], ['for the account', null], ['Miss Dior', null], ['incorrect', null], ['breakfast', null], ['សម្រាប់អតិថិជន', null],
  ['tester', null], ['Sample for a customer', null], ['gift, corrected', null], ['កាដូ', null], ['not broken, moved', null], ['broken or lost', null],
  ['counter display', null], ['other country', null], ['to the broker', null],
  // Khmer "for" in its second spelling, "split" and a town hold the letters of count, broken and lost.
  ['សំរាប់អតិថិជន', null], ['យកសំរាប់ថតរូប', null], ['បំបែកឈុត', null], ['ផ្ញើទៅបាត់ដំបង', null],
  // A word that turns the meaning: nobody can tell from the text alone, so an administrator sorts it.
  ['no loss, count only', null], ['No loss - recount', null], ['without loss', null], ['never lost, count wrong', null], ['No damage, only recount', null], ["isn't broken", null], ['isn’t broken', null],
  ['មិនខូច', null], ['មិនមែនខូចទេ', null], ['មិនបាត់ទេ រាប់ខុស', null], ['អត់បាត់', null], ['គ្មានខូច', null],
  ['Correct expiry date', null], ['expiring soon, moved to promo', null], ['expired date corrected', null], ['កែថ្ងៃផុតកំណត់', null], ['ជិតផុតកំណត់', null],
  ['Inventory check: see the shelf', null], ['ការរាប់ស្តុក: មើលធ្នើ', null], ['sold online', null], ['', null], [null, null],
]
const insert = (db, row) => db.prepare(`INSERT INTO inventory_movements (id, product_id, product_name, branch_id, branch_name, movement_type, quantity, unit_cost_usd, total_cost_usd, reason, reference_id, created_at)
  VALUES (@id, 1, 'P', 1, 'Shop', @type, @quantity, @unit, @total, @reason, @reference, '2026-09-10 03:00:00')`)
  .run({ '@id': row.id, '@type': row.type ?? 'remove', '@quantity': row.quantity ?? 2, '@unit': row.unit === undefined ? 1.5 : row.unit, '@total': row.total === undefined ? 3 : row.total, '@reason': row.reason, '@reference': row.reference ?? null })
const OTHERS = [
  { id: 901, type: 'sale', reason: 'broken' }, { id: 902, type: 'damage_out', reason: 'broken' }, { id: 903, type: 'adjustment', quantity: -2, reason: 'lost' },
  { id: 904, quantity: -2, reason: 'lost' }, { id: 905, reason: 'Undo: lost', reference: 'revert:77' }, { id: 906, reason: 'Dated stock count import' },
]
function filled() {
  const db = chain()
  REASONS.forEach(([reason], index) => insert(db, { id: index + 1, reason }))
  OTHERS.forEach((row) => insert(db, row))
  // A removal that was taken back later is sorted like any other and stays outside the loss figures.
  insert(db, { id: 950, reason: 'lost box' })
  insert(db, { id: 951, type: 'add', reason: 'Undo', reference: 'revert:950' })
  // A disposal of damaged stock, without a cost anywhere.
  insert(db, { id: 960, type: 'write_off', reason: 'Broken bottle', reference: 'damaged_lot:5', unit: null, total: null })
  return db
}
const rows = (db) => db.prepare('SELECT * FROM inventory_movements ORDER BY id').all()

check('the file is LF-only and additive', () => {
  assert.equal(sql.includes('\r'), false)
  const code = sql.split('\n').filter((line) => !line.startsWith('--')).join('\n')
  assert.equal(/WITHOUT ROWID|\bANALYZE\b|\bDROP\b|\bDELETE FROM\b|\bCHECK\b|CREATE (?!INDEX IF NOT EXISTS)/i.test(code), false)
})

check('the index holds exactly the losses that stay unsorted, and the administrator\'s list reads through it', () => {
  const db = filled()
  db.exec(sql)
  const waiting = `m.removal_kind IS NULL AND ${losses.exports.removalLossMovementWhere('m')}`
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT ${losses.exports.REMOVAL_LOSS_SELECT} ${losses.exports.REMOVAL_LOSS_FROM} WHERE ${waiting}`).all().map((row) => row.detail)
  assert.ok(plan.some((detail) => detail === 'SCAN m USING INDEX idx_inventory_movements_unsorted_loss'), plan.join('; '))
  const held = "removal_kind IS NULL AND movement_type IN ('remove', 'write_off', 'delete') AND quantity > 0"
  const inIndex = db.prepare(`SELECT id FROM inventory_movements INDEXED BY idx_inventory_movements_unsorted_loss WHERE ${held}`).all().map((row) => row.id)
  assert.deepEqual(inIndex, db.prepare(`SELECT id FROM inventory_movements NOT INDEXED WHERE ${held} ORDER BY id`).all().map((row) => row.id))
  assert.equal(inIndex.length, REASONS.filter(([, kind]) => kind === null).length + 2, 'and the two rows that never are a loss: a revert and the dated count import')
})

check('each old removal gets the kind its own words say, and an unclear one stays empty', () => {
  const db = filled()
  db.exec(sql)
  const kind = db.prepare('SELECT removal_kind FROM inventory_movements WHERE id = ?')
  REASONS.forEach(([reason, expected], index) => assert.equal(kind.get(index + 1).removal_kind, expected, `"${reason}"`))
  for (const { id } of OTHERS) assert.equal(kind.get(id).removal_kind, null, `row ${id} never was a loss`)
})

check('only the new column is written: every other value of every row is what it was', () => {
  const db = filled()
  const before = rows(db)
  const counted = db.prepare('SELECT COUNT(*) AS n FROM inventory_check_items').get().n
  db.exec(sql)
  assert.deepEqual(rows(db).map(({ removal_kind: _kind, ...row }) => ({ ...row })), before.map((row) => ({ ...row })))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inventory_check_items').get().n, counted)
  const items = db.prepare('SELECT name, "notnull" AS required, dflt_value FROM pragma_table_info(\'inventory_check_items\') WHERE name IN (\'removal_kind\',\'found_batch_id\')').all()
  assert.deepEqual(items.map((row) => ({ ...row })), [{ name: 'removal_kind', required: 0, dflt_value: null }, { name: 'found_batch_id', required: 0, dflt_value: null }])
})

check('the old loss figure is the sum of all groups: broken, lost, not sorted, and what turned out to be a count', () => {
  const db = filled()
  db.exec(sql)
  const read = (where) => losses.exports.summarizeRemovalLosses(db.prepare(`SELECT ${losses.exports.REMOVAL_LOSS_SELECT} ${losses.exports.REMOVAL_LOSS_FROM} WHERE ${where}`).all())
  const now = losses.exports.removalLossMovementWhere('m')
  const asBefore = now.replace("m.removal_kind IS NOT 'count' AND ", '')
  assert.notEqual(asBefore, now)
  const today = read(asBefore), after = read(now), counted = read(`${asBefore} AND m.removal_kind = 'count'`)
  const expected = (kind) => REASONS.filter(([, got]) => got === kind).length * 3
  assert.deepEqual([after.removal_loss_broken_usd, after.removal_loss_lost_usd, after.removal_loss_unsorted_usd], [expected('broken'), expected('lost'), expected(null)])
  assert.equal(after.removal_loss_usd + counted.removal_loss_usd, today.removal_loss_usd)
  assert.equal(after.removal_loss_qty + counted.removal_loss_qty, today.removal_loss_qty)
})

check('the recovery line takes back what the file sorted, and leaves what an administrator sorted afterwards and what is chosen on new removals', () => {
  const line = sql.split('\n').find((text) => text.startsWith('-- UPDATE inventory_movements SET removal_kind = NULL')).slice(3).replace('<the time 0343 ran>', '2026-12-29 12:00:00')
  const db = filled()
  db.exec(sql)
  const before = rows(db)
  const byHand = REASONS.findIndex(([reason]) => reason === 'lip gloss') + 1, takenBack = REASONS.findIndex(([reason]) => reason === 'discount item') + 1
  db.exec(`UPDATE inventory_movements SET removal_kind='broken' WHERE id=${byHand};
    INSERT INTO undo_snapshots(kind,status,payload_json) VALUES('loss.sort','applied','{"text":"lip gloss","kind":"broken","ids":[${byHand}],"generation":0}'),('loss.sort','reversed','{"text":"discount item","kind":"lost","ids":[${takenBack}],"generation":1}');
    INSERT INTO inventory_movements(id,product_id,branch_id,movement_type,quantity,reason,removal_kind,created_at) VALUES(990,1,1,'remove',1,'fell','broken','2026-12-30 03:00:00')`)
  db.exec(line)
  assert.deepEqual(db.prepare('SELECT id, removal_kind FROM inventory_movements WHERE removal_kind IS NOT NULL ORDER BY id').all().map((row) => ({ ...row })), [{ id: byHand, removal_kind: 'broken' }, { id: 990, removal_kind: 'broken' }])
  assert.deepEqual(rows(db).filter((row) => row.id !== 990).map(({ removal_kind: _kind, ...row }) => row), before.map(({ removal_kind: _kind, ...row }) => row))
})

check('the census counts, before the file runs, exactly what the file writes', () => {
  const db = filled()
  const groups = db.prepare(census).all()
  const goes = (kind, field) => groups.filter((group) => group.goes_to === kind).reduce((sum, group) => sum + group[field], 0)
  db.exec(sql)
  for (const kind of ['broken', 'lost', 'count']) {
    assert.equal(goes(kind, 'rows_0343'), db.prepare('SELECT COUNT(*) AS n FROM inventory_movements WHERE removal_kind = ?').get(kind).n, kind)
  }
  const after = losses.exports.summarizeRemovalLosses(db.prepare(`SELECT ${losses.exports.REMOVAL_LOSS_SELECT} ${losses.exports.REMOVAL_LOSS_FROM} WHERE ${losses.exports.removalLossMovementWhere('m')}`).all())
  assert.deepEqual([goes('broken', 'loss_value_usd'), goes('lost', 'loss_value_usd'), goes('', 'loss_value_usd')], [after.removal_loss_broken_usd, after.removal_loss_lost_usd, after.removal_loss_unsorted_usd])
  assert.equal(groups.reduce((sum, group) => sum + (group.goes_to === 'count' ? 0 : group.loss_rows_without_cost), 0), after.removal_loss_unvalued_rows)
  assert.ok(groups.length >= 9 && groups.length <= 12, `the groups are listed on their own: ${groups.map((group) => group.what).join(' | ')}`)
})

check('the statements of the Worker that runs today still work, a second run and a half-run are refused', () => {
  const db = chain()
  db.exec(sql)
  insert(db, { id: 1, reason: 'lost' })
  assert.equal(db.prepare('SELECT removal_kind FROM inventory_movements WHERE id = 1').get().removal_kind, null, 'a row without a kind is accepted and stays unsorted')
  assert.throws(() => db.exec(sql), /removal_kind_0343_pre/)
  const half = chain()
  half.exec('ALTER TABLE inventory_check_items ADD COLUMN found_batch_id INTEGER')
  assert.throws(() => half.exec(sql), /removal_kind_0343_pre/)
})

console.log(`${passed} checks passed`)
