'use strict'
// Parity on a real database (every migration): a count n short takes the same units from the same received dates as a sale of n with no date picked.
// Run: node scripts/test-count-spread-parity-native.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { transformSync } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const cache = new Map()
function load(file) {
  if (cache.has(file)) return cache.get(file).exports
  const module = { exports: {} }; cache.set(file, module)
  const source = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs', target: 'es2022' }).code
  new Function('require', 'module', 'exports', source)(id => id.startsWith('.') ? load(path.resolve(path.dirname(file), id.endsWith('.ts') ? id : `${id}.ts`)) : require(id), module, module.exports)
  return module.exports
}
const { allocateAcrossLots, readFifoLotAvailability, TILL_LOT_ORDER_SQL } = load(path.join(__dirname, '../src/lib/productBatches.ts'))
const { spreadTotal } = load(path.join(__dirname, '../src/lib/countSpread.ts'))

const raw = openDb(loadAll())
const db = { prepare(sql) { const statement = raw.prepare(sql); return { all: async params => statement.all(params) ?? [] } } }

async function main() {
  assert.equal(typeof TILL_LOT_ORDER_SQL, 'string')
  // Ids and batch numbers are out of date order on purpose; one tie on the date, one date with none, one empty, one inactive.
  seedStockFixture(raw, () => {
    raw.prepare('INSERT INTO products(id,name,stock_quantity) VALUES(1,@name,16)').run({ name: 'Parity' })
    raw.prepare("INSERT OR IGNORE INTO branches(id,name,is_active) VALUES(1,'One',1)").run()
    raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(1,1,16)').run()
    const rows = [[11, '2026-12-01', 3, 3, 1], [12, null, 1, 2, 1], [13, '2026-11-01', 5, 4, 1], [14, '2026-11-01', 4, 2, 1], [15, '2026-09-01', 2, 5, 1], [16, '2026-08-01', 6, 0, 1], [17, '2026-07-01', 7, 0, 0]]
    for (const [id, received, number, quantity, active] of rows) {
      raw.prepare('INSERT INTO product_batches(id,variant_product_id,batch_key,received_at,batch_number,is_active) VALUES(@id,1,@key,@received,@number,@active)').run({ id, key: `parity-${id}`, received, number, active })
      raw.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(@id,1,@quantity)').run({ id, quantity })
    }
  })
  const counted = raw.prepare(`SELECT pb.id AS batchId, bbs.quantity AS quantity FROM product_batches pb
    JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id AND bbs.branch_id=1 WHERE pb.variant_product_id=1 AND pb.is_active=1 ORDER BY ${TILL_LOT_ORDER_SQL}`).all()
  const till = await readFifoLotAvailability(db, 1, 1)
  assert.deepEqual(till.map(lot => lot.batchId), [15, 14, 13, 11, 12], 'the till: oldest first, no date last')
  for (let n = 1; n <= 16; n++) {
    const sale = allocateAcrossLots(till, n)
    const count = spreadTotal(counted, 16, 16 - n)
    assert.deepEqual(count.lines.map(entry => [entry.batchId, entry.from - entry.to]), sale.takes.map(take => [take.batchId, take.quantity]), `n=${n}`)
    assert.equal(count.uncovered, sale.uncovered)
  }
  console.log('PASS a count n short takes what a sale of n takes, n = 1..16')
}
main().catch(error => { console.error(error); process.exit(1) })
