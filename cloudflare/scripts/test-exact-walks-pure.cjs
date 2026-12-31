'use strict'
// Random walks over the real routes (harness/exact-walk.cjs): sell, pay, pay later, edit, add, return in parts, exchange, cancel, bring back, undo, redo, transfer, add, remove,
// set, count, in any order, one by one and two at once. After every step the whole shop is recounted from the raw rows and compared with books kept by meaning. Synthetic data.
//
//   node scripts/test-exact-walks-pure.cjs                                          the fixed seeds of the gate and the controls (under a minute)
//   node scripts/test-exact-walks-pure.cjs --from=1000 --walks=500 --seconds=600     a long run by hand: other seeds, stops after the time given
//   node scripts/test-exact-walks-pure.cjs --from=1000 --walks=1 --wide=torn,cells    only these finishes of the shop, to look at an older version; without it all of them: torn,drawer,stockin,tax,points,sheet,cells,note,rows,again,long,merge,dates,free,ownrow
//   node scripts/test-exact-walks-pure.cjs --from=1000 --walks=50 --files            with files: stock to add, take off or set, prices, new products, the stock sheet, the count of a day
//   node scripts/test-exact-walks-pure.cjs --from=1000 --walks=50 --shifts           the shift is ended and opened again on the way (slower: it waits for whole seconds)
//   node scripts/test-exact-walks-pure.cjs --from=1000 --walks=50 --late             older actions are undone and done again after other things have happened
//   node scripts/test-exact-walks-pure.cjs --controls                                only the planted faults
// A failing walk prints its seed, its conditions and the shortest list of steps that still fails.
const assert = require('node:assert/strict')
const { createExactShop } = require('./harness/exact-shop.cjs')
const { makeWalk, makeConditions, runWalk, shorten } = require('./harness/exact-walk.cjs')

const given = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, '').split('=')).map(([name, value]) => [name, value ?? true]))
const number = (name, otherwise) => { const value = Number(given[name] ?? otherwise); assert.ok(Number.isFinite(value) && value >= 0, `--${name} needs a number`); return value }
const byHand = Object.keys(given).length > 0
const FROM = number('from', 1), WALKS = number('walks', 7), LENGTH = number('length', byHand ? 35 : 24), SECONDS = number('seconds', 0)

// Each control spoils one figure behind the app's back (a trigger that lives as long as its walk) and names the rule that has to notice.
const AFTER = (type, sql) => `CREATE TRIGGER exact_control AFTER INSERT ON inventory_movements WHEN NEW.movement_type='${type}' BEGIN ${sql}; END`
const AFTER_SALE = (sql) => AFTER('sale', sql)
const CONTROLS = [
  ['product equals its branches', ['sell'], AFTER_SALE('UPDATE products SET stock_quantity=stock_quantity+1 WHERE id=NEW.product_id')],
  ['stock is what the actions mean', ['sell'], AFTER_SALE('UPDATE branch_stock SET quantity=quantity-1 WHERE product_id=NEW.product_id AND branch_id=NEW.branch_id; UPDATE products SET stock_quantity=stock_quantity-1 WHERE id=NEW.product_id')],
  ['branch equals its received dates', ['sell'], AFTER_SALE('UPDATE branch_batch_stock SET quantity=quantity+1 WHERE branch_id=NEW.branch_id AND batch_id=(SELECT MAX(id) FROM product_batches WHERE variant_product_id=NEW.product_id)')],
  ['every change has a movement', ['transfer'], AFTER('transfer_in', 'DELETE FROM inventory_movements WHERE id=NEW.id')],
  ['a refusal changes nothing', ['sell'], AFTER_SALE('UPDATE sales SET tax_usd=COALESCE(tax_usd,0)+1 WHERE id=NEW.reference_id')],
  ['total is lines, discount, tax and delivery', ['sell', 'addStock'], AFTER('add', 'UPDATE sales SET tax_usd=COALESCE(tax_usd,0)+1')],
  ['paid is the sum of its payments', ['sell', 'addStock'], AFTER('add', 'UPDATE sales SET amount_paid_usd=amount_paid_usd+1')],
  ['the drawer equals the shift', ['sell'], AFTER_SALE('UPDATE shift_sessions SET opening_float_usd=opening_float_usd+1')],
  ['points are what the sales earned', ['sell'], AFTER_SALE("INSERT INTO loyalty_point_adjustments(customer_id,points,note) VALUES(701,5,'control')"), { points: true }],
  // A file that stopped part way and forgot which rows it had already done would do them again at Retry.
  ['stock is what the actions mean', ['file'], 'CREATE TRIGGER exact_control AFTER INSERT ON import_stock_action_guards BEGIN DELETE FROM import_stock_action_guards WHERE rowid=NEW.rowid; END', { files: true }],
  ['undo gives the exact start', ['setStock', 'undo'], "CREATE TRIGGER exact_control AFTER UPDATE OF status ON action_history WHEN NEW.status='redoable' BEGIN UPDATE products SET cost_price_usd=cost_price_usd+1 WHERE id=101; END"],
]

async function walks(shop) {
  const started = Date.now(), tally = new Map(), failures = []
  let ran = 0
  for (let seed = FROM; seed < FROM + WALKS && (!SECONDS || Date.now() - started < SECONDS * 1000); seed += 1, ran += 1) {
    const files = Boolean(given.files) || (!byHand && seed % 7 === 3), merges = Boolean(given.merges) || (!byHand && seed % 7 === 6)
    const steps = makeWalk(seed, LENGTH, { files, shifts: Boolean(given.shifts), late: Boolean(given.late) || (!byHand && seed % 7 === 5), merges }), conditions = { ...makeConditions(seed), files, merges, wide: typeof given.wide === 'string' ? given.wide.split(',') : true }
    const failure = await runWalk(shop, steps, tally, conditions)
    if (!failure) continue
    const first = !failures.some((other) => other.rule === failure.rule)
    failures.push({ seed, rule: failure.rule })
    if (!first) { console.log(`seed ${seed}: ${failure.message}`); continue }
    const short = await shorten(shop, steps, failure, { conditions, ms: 60000 })
    console.log(`\nseed ${seed}, step ${failure.at + 1} of ${LENGTH}: ${failure.message}\n  conditions ${JSON.stringify(conditions)}\n  shortest walk, ${short.steps.length} steps: ${JSON.stringify(short.steps)}\n  ${short.failure.message}\n  last request ${JSON.stringify(short.failure.last)?.slice(0, 1500)}`)
  }
  return { ran, tally, failures, ms: Date.now() - started }
}

async function controls(shop) {
  for (const [rule, kinds, plant, conditions] of CONTROLS) {
    let found = null
    for (let seed = 1; seed <= 40 && !found; seed += 1) {
      const steps = kinds.map((kind, i) => ({ kind, seed: seed * 100 + i }))
      assert.equal(await runWalk(shop, steps, new Map(), conditions), null, `${rule}: the same steps without the planted fault are clean`)
      found = await runWalk(shop, steps, new Map(), { ...conditions, plant })
    }
    assert.equal(found?.rule, rule, `a planted fault must be found by its rule: ${found?.message ?? 'nothing found'}`)
  }
  // A long walk with one planted fault comes back as the one or two steps that matter.
  const [rule, , plant] = CONTROLS[3]
  const steps = makeWalk(7, 12).filter((step) => step.kind !== 'transfer').concat([{ kind: 'transfer', seed: 100 }, { kind: 'transfer', seed: 200 }, { kind: 'transfer', seed: 300 }])
  const failure = await runWalk(shop, steps, new Map(), { plant })
  assert.equal(failure?.rule, rule)
  const short = await shorten(shop, steps, failure, { conditions: { plant } })
  assert.equal(short.steps.length, 1, `shortened to ${JSON.stringify(short.steps)}`)
  console.log(`PASS ${CONTROLS.length} planted faults, each found by its own rule; a walk of ${steps.length} steps shortened to 1`)
}

async function main() {
  const shop = await createExactShop({})
  if (given.controls) { await controls(shop); shop.world.dispose(); return }
  const { ran, tally, failures, ms } = await walks(shop)
  const kinds = new Map()
  for (const [what, n] of tally) { const [kind, answer] = what.split(' '); const sum = kinds.get(kind) ?? { ok: 0, other: 0 }; sum[answer?.startsWith('ok') || kind === 'look' || answer === 'answered' ? 'ok' : 'other'] += n; kinds.set(kind, sum) }
  console.log(`${ran} walks of ${LENGTH} steps from seed ${FROM} in ${Math.round(ms / 1000)} s: ${[...kinds].sort().map(([kind, sum]) => `${kind} ${sum.ok}${sum.other ? ` (${sum.other} refused or nothing to do)` : ''}`).join(', ')}`)
  const files = [...tally].filter(([what]) => what.startsWith('file ok')).map(([what, n]) => `${what.slice(8)} ${n}`).sort()
  if (files.length) console.log(`files: ${files.join(', ')}`)
  if (byHand) { for (const { seed, rule } of failures) console.log(`FAIL seed ${seed}: ${rule}`) } else {
    // A walk that is refused everywhere proves nothing: the fixed seeds together do every kind of step.
    for (const kind of ['sell', 'pay', 'cancel', 'bringBack', 'addItems', 'edit', 'returnPart', 'returnStatus', 'transfer', 'addStock', 'removeStock', 'setStock', 'file', 'undo', 'together']) assert.ok(kinds.get(kind)?.ok, `no walk did: ${kind}`)
  }
  assert.deepEqual(failures, [], 'every walk keeps every rule')
  console.log(`PASS ${ran} random walks: stock, received dates, movements, money, points, drawer, revenue, undo and redo agree after every step`)
  if (!byHand) await controls(shop)
  shop.world.dispose()
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
