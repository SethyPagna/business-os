'use strict'
// Every stock change a product import makes leaves a movement. Real Worker, every migration, the whole job over HTTP.
// The harness is the one at the top of test-al-stock-b-native.cjs, plus a fault that fails a statement before it writes.
// Run (from cloudflare/): node scripts/test-product-import-movement-native.cjs [--before]
//   --before  control: the movements are switched off again in memory, so the cases must go RED.
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')

function harness() {
  const file = path.join(__dirname, 'test-al-stock-b-native.cjs')
  let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  text = text.slice(0, text.indexOf('// FINDING B --'))
  const swap = (from, to) => { if (!text.includes(from)) throw new Error('harness anchor missing: ' + from); text = text.split(from).join(to) }
  swap('async function before(sqls, env) {\n', `async function before(sqls, env) {
  for (const fault of control.ackLoss) if (fault.before && fault.times > 0 && matches(fault.pattern, sqls)) { fault.times--; fault.hits++; throw new Error('D1_ERROR: Network connection lost') }
`)
  swap('if (fault.times > 0 && matches(fault.pattern, sqls)) {', 'if (!fault.before && fault.times > 0 && matches(fault.pattern, sqls)) {')
  const loaded = new Module(file, module)
  loaded.filename = file
  loaded.paths = Module._nodeModulePaths(__dirname)
  loaded._compile(text + '\nmodule.exports = { world, check, finish, executeRawStockTransaction }\n', file)
  return loaded.exports
}
const { world, check, finish, executeRawStockTransaction } = harness()

const patches = process.argv.includes('--before') ? [
  { name: 'no-snapshot-movement', file: 'src/lib/productBatches.ts', from: '    ...movement,\n', to: '' },
  { name: 'no-opening-movement', file: 'src/lib/importEngine.ts', from: 'if (Number(d.stock_quantity) > 0) {\n              rowWriteGroup.push(', to: 'if (false) {\n              rowWriteGroup.push(' },
] : []

let seq = 0
async function seed(H, quantity) {
  const n = ++seq, p = 700 + n, name = 'Snapshot ' + p, barcode = '99100' + p
  await executeRawStockTransaction(H.db, [
    H.db.prepare('INSERT INTO products(id,name,barcode,stock_quantity,is_active) VALUES(?,?,?,?,1)').bind(p, name, barcode, quantity),
    H.db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,?)').bind(p, quantity),
    H.db.prepare("INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,batch_number,is_active) VALUES(?,?,?,?,'2026-09-02',1,1)").bind(p * 10, p, 'K' + p, 'K' + p),
    H.db.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,1,?)').bind(p * 10, quantity),
  ])
  return { p, name, barcode }
}
const line = (s, quantity) => `${s.name},${s.barcode},LC Store,${quantity}`
async function importFile(H, lines) {
  const created = await H.api('POST', '/api/import-jobs', { type: 'products', policy: {} })
  const id = created.body.job.id
  await H.multipart(`/api/import-jobs/${id}/csv`, 'file', 'stock.csv', ['name,barcode,branch,stock_quantity', ...lines].join('\n') + '\n')
  await H.api('POST', `/api/import-jobs/${id}/start`, {})
  await H.api('POST', `/api/import-jobs/${id}/approve`, {})
  return { id, job: (await H.api('GET', `/api/import-jobs/${id}`)).body.job }
}
async function redeliver(H, id) {
  const worker = await H.mf.getWorker()
  await worker.queue('business-os-import', [{ id: 'again-' + ++seq, timestamp: new Date(), body: { jobId: id, kind: 'apply' }, attempts: 2 }])
}
const state = async (H, p) => ({
  branch: (await H.q1('SELECT quantity q FROM branch_stock WHERE product_id=? AND branch_id=1', p))?.q ?? null,
  dates: (await H.q1('SELECT COALESCE(SUM(s.quantity),0) q FROM branch_batch_stock s JOIN product_batches d ON d.id=s.batch_id WHERE d.variant_product_id=? AND s.branch_id=1', p)).q,
  total: (await H.q1('SELECT stock_quantity q FROM products WHERE id=?', p)).q,
  moves: (await H.q('SELECT movement_type t, quantity q FROM inventory_movements WHERE product_id=? ORDER BY id', p)).map(r => [r.t, r.q]),
})
const final = (branch, moves) => ({ branch, dates: branch, total: branch, moves })
const net = moves => moves.reduce((sum, [t, q]) => sum + (t === 'out' || t === 'remove' ? -q : q), 0)

async function main() {
  const H = await world({ patches })

  await check('I1', 'down, up and equal, each with its movement; a second delivery adds none', 'F2', async t => {
    const down = await seed(H, 20), up = await seed(H, 5), equal = await seed(H, 8)
    const { id, job } = await importFile(H, [line(down, 5), line(up, 20), line(equal, 8)])
    t.eq('job finished', job.status, 'completed')
    t.eq('down', await state(H, down.p), final(5, [['out', 15]]))
    t.eq('up', await state(H, up.p), final(20, [['in', 15]]))
    t.eq('equal', await state(H, equal.p), final(8, []))
    const row = await H.q1('SELECT reason, reference_id, unit_cost_usd, user_id FROM inventory_movements WHERE product_id=?', down.p)
    t.eq('row', row && [row.reason, row.reference_id, row.unit_cost_usd, row.user_id], [`Product import ${id}, row 2 (stock from 20 to 5)`, `product-import:${id}:2`, null, 1])
    await redeliver(H, id)
    t.eq('again', await state(H, down.p), final(5, [['out', 15]]))
    const movement = await H.q1('SELECT id FROM inventory_movements WHERE product_id=?', down.p)
    if (movement) {
      const refused = await H.api('POST', `/api/inventory/movements/${movement.id}/revert`, {})
      t.eq('single Revert', [refused.status, refused.body.code], [409, 'revert_import_snapshot'])
    }
  })

  await check('I2', 'a new imported product gets its opening movement on its own date', 'F2', async t => {
    const name = 'Brand new ' + ++seq
    await importFile(H, [`${name},99200${seq},LC Store,7`])
    const product = await H.q1('SELECT id FROM products WHERE name=?', name)
    t.eq('new', await state(H, product.id), final(7, [['add', 7]]))
    t.eq('on the new date', (await H.q1('SELECT COUNT(*) n FROM inventory_movements m JOIN product_batches d ON d.id=m.batch_id WHERE m.product_id=? AND d.variant_product_id=?', product.id, product.id)).n, 1)
  })

  await check('I3', 'two rows of one product in one file: movements add up to the final figure', 'F2', async t => {
    const s = await seed(H, 20)
    await importFile(H, [line(s, 5), line(s, 4)])
    const after = await state(H, s.p)
    t.note(JSON.stringify(after))
    t.eq('adds up', [after.branch, after.total, 20 + net(after.moves)], [after.dates, after.dates, after.branch])
  })

  await check('I4', 'the part cut before its write, then run again', 'F2', async t => {
    const s = await seed(H, 20)
    await H.control('ackloss', { faults: [{ pattern: 'INSERT INTO inventory_movements', times: 20, before: true }] })
    const { id } = await importFile(H, [line(s, 5)])
    const hits = (await H.controlGet('ackloss/result'))[0].hits
    await H.disarm()
    if (!process.argv.includes('--before')) {
      t.ok('cut', hits > 0, hits)
      t.eq('nothing written', await state(H, s.p), final(20, []))
      await redeliver(H, id)
    }
    t.eq('run again', await state(H, s.p), final(5, [['out', 15]]))
  })

  await H.dispose()
  finish('product-import-movement')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
