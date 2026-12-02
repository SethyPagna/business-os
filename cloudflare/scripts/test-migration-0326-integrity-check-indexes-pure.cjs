'use strict'
// Pins migration 0326 on the REAL migration chain: schema only, exactly two PARTIAL indexes, IF NOT EXISTS, LF-only, no comment line with a semicolon (D1 parses
// remote migrations server-side), and each index WHERE is exactly the predicate the integrity check's own COUNT statement uses (the test loads lib/dataIntegrity.ts and
// captures the statements it issues), so the counts read through the index with and without ANALYZE.
//
// Run: node scripts/test-migration-0326-integrity-check-indexes-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const ts = require('typescript')

const directory = path.join(__dirname, '../migrations')
const migration = '0326_integrity_check_indexes.sql'
const sql = fs.readFileSync(path.join(directory, migration), 'utf8')
assert.equal(sql.includes('\r'), false, 'the migration is LF-only')
assert.equal(/WITHOUT ROWID/i.test(sql), false, 'a table without rowid breaks backups, and this adds only indexes')
assert.equal(/ANALYZE/i.test(sql.replace(/^--.*$/gm, '')), false, 'no ANALYZE')
assert.equal(sql.split('\n').some((line) => line.startsWith('--') && line.includes(';')), false, 'no semicolon in a comment line')
const statements = sql.split('\n').filter((line) => !line.startsWith('--')).join('\n').split(';').map((text) => text.trim()).filter(Boolean)
assert.deepEqual(statements, [
  'CREATE INDEX IF NOT EXISTS idx_sale_items_unknown_cost ON sale_items (id) WHERE cost_price_usd IS NULL',
  "CREATE INDEX IF NOT EXISTS idx_inventory_movements_unknown_cost ON inventory_movements (id) WHERE unit_cost_usd IS NULL AND movement_type IN ('sale', 'return')",
], 'exactly the two statements and nothing else executable')

const files = fs.readdirSync(directory).filter((file) => file.endsWith('.sql') && file < migration).sort()
const chain = () => { const db = new DatabaseSync(':memory:'); for (const file of files) db.exec(fs.readFileSync(path.join(directory, file), 'utf8')); return db }
const norm = (text) => text.replace(/\s+/g, ' ').trim()

function loadIntegrity(seen) {
  const filename = path.join(__dirname, '../src/lib/dataIntegrity.ts')
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const db = { prepare(statement) { seen.push(statement); return { all: async () => [], get: async () => ({ n: 0, hi: null }) } } }
  const overrides = {
    './stockTransaction': {}, './db': { getDb: () => db },
    './productStockGuard': { assertProductsActive: async () => {}, productStockGuardError: () => null, productStockGuardStatement: () => ({ sql: 'SELECT 1' }) },
  }
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', output)((name) => (Object.hasOwn(overrides, name) ? overrides[name] : require(name)), mod, mod.exports)
  return mod.exports
}

;(async () => {
  let passed = 0
  const check = async (name, run) => { await run(); passed += 1; console.log(`PASS ${name}`) }

  await check('absent before, exactly the two partial indexes after, no row change, a rerun is harmless', () => {
    const db = chain()
    const names = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_sale_items_unknown_cost', 'idx_inventory_movements_unknown_cost') ORDER BY name").all().map((row) => row.name)
    assert.deepEqual(names(), [], 'absent before')
    const objects = db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all().map((row) => row.name)
    db.exec(sql)
    assert.deepEqual(names(), ['idx_inventory_movements_unknown_cost', 'idx_sale_items_unknown_cost'])
    const added = db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all().map((row) => row.name).filter((name) => !objects.includes(name)).sort()
    assert.deepEqual(added, ['idx_inventory_movements_unknown_cost', 'idx_sale_items_unknown_cost'], 'nothing else is added')
    db.exec(sql)
    assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_sale_items_unknown_cost'").get().sql.endsWith('WHERE cost_price_usd IS NULL'), true)
  })

  await check('each index WHERE is exactly the predicate of the handler COUNT statement', async () => {
    const seen = []
    const lib = loadIntegrity(seen)
    await lib.runIntegrityPart({}, { part: 'counts', after: 0 }, { salesPerRequest: 1, productsPerRequest: 1 })
    const items = seen.map(norm).find((statement) => statement.includes('FROM sale_items') && statement.includes('COUNT(*)'))
    const moves = seen.map(norm).find((statement) => statement.includes('FROM inventory_movements') && statement.includes('COUNT(*)'))
    assert.ok(items && moves, 'both COUNT statements are issued by the counts part')
    const db = chain(); db.exec(sql)
    const where = (name) => norm(db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name).sql).replace(/^.* WHERE /, '')
    assert.ok(items.endsWith(`WHERE ${where('idx_sale_items_unknown_cost')}`), `${items}`)
    assert.ok(moves.endsWith(`WHERE ${where('idx_inventory_movements_unknown_cost')}`), `${moves}`)
    for (const [statement, index] of [[items, 'idx_sale_items_unknown_cost'], [moves, 'idx_inventory_movements_unknown_cost']]) {
      assert.equal(/INDEXED BY/.test(statement), false, 'the planner picks the index, it is not named')
      for (const analyze of [false, true]) {
        if (analyze) db.exec('ANALYZE')
        const detail = db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all().map((row) => row.detail).join(' | ')
        assert.ok(detail.includes(index), `${analyze ? 'with' : 'without'} ANALYZE: ${detail}`)
      }
    }
  })

  console.log(`PASS ${passed} checks`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
