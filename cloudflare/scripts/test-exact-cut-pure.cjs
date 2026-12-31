'use strict'
// Whole or nothing: the line to the database is cut at every single call of every act, once before the call is done and once after it was done but before its answer
// arrives. Afterwards the shop must be as it was before the act or as it is after it, never in between; and when the person presses the button again (the same request),
// it must be as after one act: nothing lost, nothing twice. Acts: the pairs of test-exact-one-figure-pure.cjs, there and back. Synthetic data only.
// Money, goods and their movements must hold at every cut, or the test fails. The undo step, the line in the audit log and what the person is told are listed with --all.
//   node scripts/test-exact-cut-pure.cjs [part of a pair's name] [--all]
const assert = require('node:assert/strict')
const { createExactShop } = require('./harness/exact-shop.cjs')
const { perform } = require('./harness/exact-books.cjs')
const { doTheDiary, aside, minutes, PAIRS, END } = require('./test-exact-one-figure-pure.cjs')

const only = process.argv.slice(2).find((arg) => !arg.startsWith('--')), all = process.argv.includes('--all')
// What the shop is, without ids, times and texts. The trail (movements, undo steps) counts too: every step leaves its record, once.
const STATE = {
  sales: 'SELECT id,sale_status,total_usd,total_khr,amount_paid_usd,amount_paid_khr,change_usd,change_khr,discount_usd,membership_discount_usd,membership_points_redeemed,tax_usd,delivery_fee_usd,delivery_actual_cost_usd,customer_id,payment_method,exchange_rate,return_state FROM sales ORDER BY id',
  lines: 'SELECT sale_id,product_id,quantity,total_usd,cost_price_usd,batch_id,returned_quantity FROM sale_items ORDER BY sale_id,id',
  returns: 'SELECT id,sale_id,status,total_refund_usd,total_refund_khr,refund_cash_usd,refund_cash_khr,owed_reduction_usd,replacement_sale_id FROM returns ORDER BY id',
  'returned goods': 'SELECT return_id,product_id,quantity,stock_action FROM return_items ORDER BY return_id,id',
  stock: 'SELECT product_id,branch_id,quantity FROM branch_stock WHERE quantity<>0 ORDER BY 1,2',
  'received dates': 'SELECT pb.variant_product_id AS p,substr(pb.received_at,1,10) AS d,pb.unit_cost_usd AS c,b.branch_id AS b,SUM(b.quantity) AS n FROM branch_batch_stock b JOIN product_batches pb ON pb.id=b.batch_id GROUP BY 1,2,3,4 HAVING n<>0 ORDER BY 1,2,3,4',
  'damaged goods': 'SELECT product_id,branch_id,condition_tag,SUM(quantity_remaining) AS n FROM damaged_stock_lots GROUP BY 1,2,3 HAVING n<>0 ORDER BY 1,2,3',
  products: 'SELECT id,stock_quantity,cost_price_usd,selling_price_usd,wholesale_price_usd,is_active FROM products ORDER BY id',
  movements: 'SELECT product_id,branch_id,movement_type,quantity,total_cost_usd,COUNT(*) AS n FROM inventory_movements GROUP BY 1,2,3,4,5 ORDER BY 1,2,3,4,5',
  expenses: 'SELECT id,label,amount_usd,amount_khr,fee_date,sale_id FROM fees ORDER BY id',
  'undo steps': 'SELECT entity,status,COUNT(*) AS n FROM action_history GROUP BY 1,2 ORDER BY 1,2',
  'counts approved': 'SELECT session_id,status FROM inventory_check_approvals ORDER BY session_id',
  settings: "SELECT key,value FROM settings WHERE key LIKE '%exchange_rate%' ORDER BY key",
}
const stateOf = (world) => Object.fromEntries(Object.entries(STATE).map(([name, sql]) => [name, JSON.stringify(world.rows(sql))]))
const SMALLER = new Set(['undo steps', 'counts approved'])
const trailOf = (world) => world.row('SELECT COUNT(*) AS n FROM audit_logs').n
const apart = (a, b) => Object.keys(STATE).filter((name) => a[name] !== b[name])
const counts = { acts: 0, cuts: 0, whole: 0, nothing: 0, waited: 0 }

/** `act` with its last writing request sent through `sent(again)`; the requests before it (questions, prices to confirm) go through untouched. */
async function through(shop, act, writes, sent) {
  const call = shop.call; let seen = 0
  shop.call = async (method, url, ...rest) => { if (method === 'GET') return call(method, url, ...rest); seen += 1; const again = () => call(method, url, ...rest); return seen === writes ? sent(again, `${method} ${url}`) : again() }
  try { return { answer: await perform(shop, act), writes: seen } } finally { shop.call = call }
}
async function cutEverywhere(shop, act, name, problems) {
  const { world } = shop
  let calls = 0, writes = 0, whole, trail
  await aside(shop, async () => { writes = (await through(shop, act, 0)).writes })
  if (!writes) return
  await aside(shop, async () => {
    const trailBefore = trailOf(world)
    await through(shop, act, writes, async (again) => { const { db } = world.live(), from = db.calls, answer = await again(); calls = db.calls - from; return answer })
    whole = stateOf(world); trail = trailOf(world) - trailBefore
  })
  counts.acts += 1
  for (let at = 1; at <= calls; at += 1) for (const done of [false, true]) await aside(shop, async () => {
    const trailBefore = trailOf(world), say = (text, where = []) => problems.push({ name, text, where: where.join(', '), hard: where.some((part) => !SMALLER.has(part)), at: `${done ? 'after' : 'before'} call ${at} of ${calls}` })
    counts.cuts += 1
    let address = '', said = null
    try {
      await through(shop, act, writes, async (again, asked) => {
        address = asked
        const { db } = world.live(), before = stateOf(world); db.cut = { at: db.calls + at, done }
        const first = await again(); db.cut = null
        const middle = stateOf(world), other = apart(middle, whole)
        if (!other.length) counts.whole += 1
        else if (!apart(middle, before).length) { counts.nothing += 1; if (first.status < 300) say(`${address} answers ${first.status} although nothing was kept`) } else if (!act.act.startsWith('approve')) say(`${address} stops half-way`, other) // a count is approved product by product, and its answer says which are done
        said = await again()
        // A stock request that was cut off frees itself after two minutes; until then it answers that it is still being saved.
        if (said.status >= 300 || said.json?.failed?.length) { world.clockMs += 180_000; const later = await again(); if (later.status < 300 && !later.json?.failed?.length) counts.waited += 1; said = later }
        return said
      })
    } catch (error) { if (!said || said.status < 300) say(`the act fails: ${error.message.slice(0, 200)}`) } finally { world.live().db.cut = null }
    if (!said) return
    const wrong = apart(stateOf(world), whole), code = `${said.status}${said.json?.code ? ` ${said.json.code}` : ''}`
    if (wrong.length) say(`${address}, sent again (${code}), does not end as one act`, wrong)
    else if (said.status >= 300) say(`${address}, sent again, says ${code} although it is done`)
    if (!wrong.length && trailOf(world) - trailBefore !== trail) say(`${address}: ${trailOf(world) - trailBefore} lines in the audit log instead of ${trail}`)
  }, true)
}

async function main() {
  const shop = await createExactShop({ wholeClock: true }), problems = [], started = Date.now()
  await shop.world.run(async () => {
    await doTheDiary(shop, {})
    for (const pair of PAIRS.filter((p) => !only || p.name.includes(only))) await aside(shop, async () => {
      for (const act of minutes(pair.first ?? [], 0)) await perform(shop, act)
      for (const act of [...minutes(pair.there, 20), ...minutes(pair.back, 40)]) { await cutEverywhere(shop, act, `${pair.name}: ${act.act}`, problems); await perform(shop, act) }
      shop.at(END)
    })
  })
  shop.world.dispose()
  const by = new Map(); for (const p of problems) { const key = `${p.text.replace(/\/[0-9a-f-]{36}|\/\d+/g, '/:id')}${p.where ? ` (${p.where})` : ''}`; if (!by.has(key)) by.set(key, []); by.get(key).push(p) }
  console.log(`${counts.acts} acts cut at ${counts.cuts} places: ${counts.nothing} times nothing was kept, ${counts.whole} times all of it, ${counts.waited} times the request had to wait two minutes; ${Math.round((Date.now() - started) / 1000)} s`)
  for (const [text, list] of by) if (list[0].hard || all) console.log(`${list[0].hard ? 'NOT RIGHT' : 'SMALLER  '}  ${text}: ${list.length} times, ${[...new Set(list.map((p) => `${p.name}, ${p.at}`))].slice(0, all ? 99 : 2).join('; ')}`)
  const hard = problems.filter((p) => p.hard).length
  assert.ok(counts.acts && counts.nothing && counts.whole, 'nothing was cut')
  assert.equal(hard, 0, `${hard} cuts leave money, goods or their movements wrong`)
  console.log(`PASS money, goods and movements are whole or untouched at every cut, and done once only when sent again; ${problems.length - hard} smaller matters, listed with --all`)
}
main().catch((error) => { console.error(error.code === 'ERR_ASSERTION' ? error.message : error); process.exit(1) })
