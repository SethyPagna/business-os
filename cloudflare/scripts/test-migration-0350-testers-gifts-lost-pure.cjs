'use strict'
// 0350 (owner, 29 Dec 2026): the old removals for testers, samples and gifts, left empty by 0343, are lost. On the real migration chain: only those rows,
// only removal_kind, the total of the losses the same to the cent, a row an administrator sorted keeps his group, and a restored older set ends the same.
// Run (from cloudflare/): node scripts/test-migration-0350-testers-gifts-lost-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { DatabaseSync } = require('node:sqlite')

const directory = path.join(__dirname, '../migrations')
const sort = '0343_removal_kind.sql', name = '0350_testers_gifts_are_lost.sql'
const read = (file) => fs.readFileSync(path.join(directory, file), 'utf8')
const all = fs.readdirSync(directory).filter((file) => file.endsWith('.sql')).sort()
const chain = (until) => { const db = new DatabaseSync(':memory:'); for (const file of all) if (file < until) db.exec(read(file)); return db }
const load = (file) => {
  const module = { exports: {} }
  new Function('exports', 'module', 'require', ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/lib', file), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(module.exports, module, require)
  return module.exports
}
const losses = load('removalLosses.ts'), restored = load('restoredRowChanges.ts'), reasons = load('stockReason.ts')

let passed = 0
const check = async (title, run) => { await run(); passed++; console.log(`PASS ${title}`) }

// reason -> the group after 0343 and 0350.
const REASONS = [
  ['tester', 'lost'], ['Testers for the counter', 'lost'], ['Sample for a customer', 'lost'], ['gift', 'lost'], ['Gifts (Set to 2)', 'lost'], ['សាកល្បង', 'lost'], ['គំរូ', 'lost'], ['កាដូ', 'lost'],
  ['Tester, sample or gift: for Saturday', 'lost'], ['gift, wrong one', 'lost'],
  // Denied, or words of two groups.
  ['not a gift', null], ['no tester', null], ['មិនមែនកាដូ', null], ['gift, corrected', null], ['sample counted', null], ['lip gloss', null], ['gifted', 'lost'],
  ['sample was broken', 'broken'], ['gift lost', 'lost'], ['broken or lost gift', null],
  ['Broken bottle', 'broken'], ['Lost', 'lost'], ['Stock count', 'count'],
]
const PRICE = 0.37
const insert = (db, id, reason, extra = {}) => db.prepare(`INSERT INTO inventory_movements (id, product_id, product_name, branch_id, branch_name, movement_type, quantity, unit_cost_usd, total_cost_usd, reason, reference_id, created_at)
  VALUES (?, 1, 'P', 1, 'Shop', ?, ?, ?, ?, ?, ?, '2026-09-10 03:00:00')`)
  .run(id, extra.type ?? 'remove', extra.quantity ?? 3, PRICE, 1.11, reason, extra.reference ?? null)
const OTHERS = [
  { id: 901, type: 'sale' }, { id: 902, quantity: -2 }, { id: 903, reference: 'revert:77' },
]
const fill = (db) => { REASONS.forEach(([reason], index) => insert(db, index + 1, reason)); OTHERS.forEach(({ id, ...extra }) => insert(db, id, 'gift', extra)) }
// An administrator gave one gift another group (lib/lossSorting.ts writes the group and the record of it).
const BY_HAND = 4
const sortByHand = (db) => db.exec(`UPDATE inventory_movements SET removal_kind='broken' WHERE id=${BY_HAND};
  INSERT INTO undo_snapshots(kind,status,payload_json) VALUES('loss.sort','applied','{"text":"gift","kind":"broken","ids":[${BY_HAND}],"generation":0}')`)
const rows = (db) => db.prepare('SELECT * FROM inventory_movements ORDER BY id').all().map((row) => ({ ...row }))
const kinds = (db) => db.prepare('SELECT id, removal_kind FROM inventory_movements ORDER BY id').all().map((row) => ({ ...row }))
const figures = (db) => losses.summarizeRemovalLosses(db.prepare(`SELECT ${losses.REMOVAL_LOSS_SELECT} ${losses.REMOVAL_LOSS_FROM} WHERE ${losses.removalLossMovementWhere('m')}`).all())
const cents = (value) => Math.round(value * 100)

const sorted = () => { const db = chain(sort); fill(db); db.exec(read(sort)); for (const file of all) if (file > sort && file < name) db.exec(read(file)); sortByHand(db); return db }

async function main() {
  await check('the file is LF-only and writes one column of one table', () => {
    assert.equal(read(name).includes('\r'), false)
    const code = read(name).split('\n').filter((line) => !line.startsWith('--')).join('\n')
    assert.equal(/\b(ANALYZE|DROP|DELETE FROM|INSERT|ALTER|CREATE|REPLACE INTO)\b/i.test(code), false)
    assert.deepEqual(code.match(/\bUPDATE\b[^\n]*/g), ["UPDATE inventory_movements SET removal_kind = 'lost'"])
  })

  await check('testers, samples and gifts become lost; denied words, two groups and the administrator\'s own stay', () => {
    const db = sorted()
    const before = rows(db), was = figures(db)
    db.exec(read(name))
    const kind = db.prepare('SELECT removal_kind FROM inventory_movements WHERE id = ?')
    REASONS.forEach(([reason, expected], index) => assert.equal(kind.get(index + 1).removal_kind, index + 1 === BY_HAND ? 'broken' : expected, `"${reason}"`))
    for (const { id } of OTHERS) assert.equal(kind.get(id).removal_kind, null, `row ${id} never was a loss`)
    assert.deepEqual(rows(db).map(({ removal_kind: _k, ...row }) => row), before.map(({ removal_kind: _k, ...row }) => row), 'nothing else is written')

    const now = figures(db)
    assert.equal(cents(now.removal_loss_usd), cents(was.removal_loss_usd), 'the total is the same to the cent')
    assert.equal(now.removal_loss_qty, was.removal_loss_qty)
    const moved = cents(now.removal_loss_lost_usd) - cents(was.removal_loss_lost_usd)
    assert.ok(moved > 0)
    assert.equal(cents(was.removal_loss_unsorted_usd) - cents(now.removal_loss_unsorted_usd), moved, 'not sorted goes down by what lost goes up')
    assert.equal(cents(now.removal_loss_broken_usd), cents(was.removal_loss_broken_usd))
  })

  await check('the recovery line takes back exactly what the file wrote', () => {
    const db = sorted()
    const before = kinds(db)
    db.exec(read(name))
    assert.notDeepEqual(kinds(db), before)
    const line = read(name).split('\n').find((text) => text.startsWith('-- UPDATE inventory_movements SET removal_kind = NULL'))
    db.exec(line.slice(3).replace('<the time 0343 ran>', '2026-12-29 12:00:00'))
    assert.deepEqual(kinds(db), before)
  })

  await check('a restored older set ends with the same groups as 0343 and 0350 give, and the administrator\'s row keeps his', async () => {
    const live = sorted()
    live.exec(read(name))
    const repeat = async (db, columns, migration) => restored.repeatRowChanges(new Map([['inventory_movements', columns]]), migration,
      new Map([['inventory_movements', new Set(['removal_kind'])]]), async (statements) => { for (const statement of statements) db.exec(statement) })
    // From before 0343: the set names no group at all, so nobody had sorted anything.
    const old = chain('9999'); fill(old)
    assert.deepEqual(await repeat(old, ['id', 'reason'], 340), [343, 350])
    sortByHand(old)
    assert.deepEqual(kinds(old), kinds(live))
    // From between 0343 and 0350: the groups and the administrator's choice come with the set.
    const between = chain('9999'); fill(between)
    for (const row of kinds(sorted())) between.prepare('UPDATE inventory_movements SET removal_kind = ? WHERE id = ?').run(row.removal_kind, row.id)
    assert.deepEqual(await repeat(between, ['id', 'reason', 'removal_kind'], 348), [350])
    assert.deepEqual(kinds(between), kinds(live))
    assert.deepEqual(await repeat(between, ['id', 'reason', 'removal_kind'], 350), [])
  })

  await check('the first list has Tester, sample or gift as lost, only while no reason has a group', () => {
    const label = 'Tester, sample or gift'
    assert.equal(reasons.reasonNamed(reasons.savedReasons('[]'), label).counts_as, 'lost')
    assert.equal(reasons.reasonNamed(reasons.savedReasons(JSON.stringify([{ type: 'adjust', label: 'Broken', counts_as: 'broken' }])), label), null)
  })

  await check('the Khmer words of the reason are words the sorting knows', () => {
    const words = JSON.parse(fs.readFileSync(path.join(__dirname, '../../frontend/src/lang/km.json'), 'utf8')).stock_reason_tester_gift
    const db = chain(sort); insert(db, 1, words)
    for (const file of all) if (file >= sort) db.exec(read(file))
    assert.equal(kinds(db)[0].removal_kind, 'lost', words)
  })

  console.log(`${passed} checks passed`)
}
main().catch((error) => { console.error(error); process.exit(1) })
