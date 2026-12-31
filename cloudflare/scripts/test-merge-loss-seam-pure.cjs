'use strict'
// A merge that removes stock writes ONE loss for it, with the person's reason. The one road without a reason is the redo of a merge from before the reason was asked:
// it writes what that merge wrote, a negative line without a cost, which is no loss. No new request reaches that road: each caller that may remove stock passes the
// removal, and it refuses a request without a reason first.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const owner = { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' }

function world() {
  const h = createProductsRouteHarness({ user: owner })
  const raw = h.raw
  const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
  const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
  run(`INSERT INTO branches(id,name,is_active) VALUES(91,'Shop',1)`)
  for (const [id, stock] of [[1, 0], [2, 5]]) run(`INSERT INTO products(id,name,name_key,barcode,unit,stock_quantity,selling_price_usd,cost_price_usd,is_active) VALUES(${id},'Tea','tea','8100','pcs',${stock},5,2,1)`)
  run(`INSERT INTO product_batches(id,variant_product_id,batch_key,received_at,unit_cost_usd,is_active) VALUES(21,2,'k21','2026-12-28',2,1)`)
  run('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(21,91,5)')
  run('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(2,91,5)')
  const lines = () => raw.prepare("SELECT movement_type AS type, quantity AS q, total_cost_usd AS usd, reason FROM inventory_movements WHERE movement_type IN ('write_off','adjustment')").all({}).map((row) => ({ ...row }))
  const losses = h.load('lib/removalLosses.ts')
  const lost = () => losses.summarizeRemovalLosses(raw.prepare(`SELECT ${losses.REMOVAL_LOSS_SELECT} ${losses.REMOVAL_LOSS_FROM} WHERE ${losses.removalLossMovementWhere('m')}`).all({}))
  const check = (name, line, loss, note) => {
    assert.deepEqual(lines().map((row) => [row.type, row.q, row.usd]), [line], `${name}: ${JSON.stringify(lines())}`)
    assert.match(lines()[0].reason, note, name)
    assert.deepEqual([lost().removal_loss_qty, lost().removal_loss_usd], loss, name)
    console.log(`PASS ${name}`)
  }
  return { h, raw, DB, check, lines }
}

/** Every call of the merge writer in the Worker: its stock answer (argument 8) and its removal (argument 12), as written. */
function writerCalls() {
  const calls = [], root = path.join(__dirname, '../src')
  const walk = (dir) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name)
    if (entry.isDirectory()) { walk(at); continue }
    if (!entry.name.endsWith('.ts')) continue
    const text = fs.readFileSync(at, 'utf8')
    if (!text.includes('foldDuplicateProductInto(')) continue
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'foldDuplicateProductInto') {
        const said = (index) => node.arguments[index]?.getText() ?? ''
        calls.push({ context: said(6), stock: said(7), removal: said(11) })
      }
      ts.forEachChild(node, visit)
    }
    visit(ts.createSourceFile(at, text, ts.ScriptTarget.Latest, true))
  } }
  walk(root)
  return calls
}

;(async () => {
  const ask = (w, body) => w.h.app.request('http://local/possible-duplicates/merge', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ keepId: 1, mergeId: 2, stock: 'write_off', ...body }) }, { DB: w.DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  const named = world()
  const bare = await ask(named, {}), answer = await bare.json()
  assert.deepEqual([bare.status, answer.code, named.lines()], [400, 'stock_reason_required', []], JSON.stringify(answer))
  const res = await ask(named, { stock_reason: 'Missing', reason: 'Not on the shelf' })
  assert.equal(res.status, 200, JSON.stringify(await res.json()))
  named.check('a new merge: refused without a reason, one loss with it', ['write_off', 5, 10], [5, 10], /Not on the shelf.*removed -- stock written off/s)

  const unnamed = world()
  await unnamed.h.load('routes/products.ts').foldDuplicateProductInto({ DB: unnamed.DB }, unnamed.h.db, owner, { id: 1, name: 'Tea' }, { id: 2, name: 'Tea' },
    new Map([[91, 'Shop']]), 'redo merge', 'write_off')
  unnamed.check('the redo of a merge from before the reason: its own line, no loss', ['adjustment', -5, null], [0, 0], /removed -- stock written off/)

  const calls = writerCalls(), mayRemove = calls.filter((call) => call.stock !== "'merge'")
  assert.ok(calls.length >= 8, `${calls.length} calls found`)
  assert.deepEqual(mayRemove.map((call) => [call.stock, call.removal]).sort(), [
    ["ctx.reversal.stockDisposition || 'merge'", ''], // the redo of a reviewed group, whose forward merges only ever move stock
    ['selectedChoice', "selectedChoice === 'write_off' ? writeOff?.removal : undefined"],
    ['stockChoice ?? \'merge\'', 'writeOff?.removal'],
    ['stockDisposition', 'removal'], // the redo of one merge: the removal its payload holds
  ].sort(), 'a caller that may remove stock passes the removal')
  assert.ok(calls.some((call) => call.context === "'reviewed product conflict group'" && call.stock === "'merge'"), 'a reviewed group moves the stock')
  const route = fs.readFileSync(path.join(__dirname, '../src/routes/products.ts'), 'utf8')
  assert.equal(route.match(/await checkMergeWriteOff\(/g).length, 2)
  assert.equal(route.match(/if \(writeOff\?\.refusal\) return c\.json\(/g).length, 2, 'both requests that may remove stock refuse one without a reason')
  console.log('PASS no new request reaches the road without a reason')
})().catch((error) => { console.error(error); process.exit(1) })
