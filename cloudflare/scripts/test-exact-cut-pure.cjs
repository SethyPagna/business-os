'use strict'
// Whole or nothing: the line to the database is cut at every single call of every act, once before the call is done and once after it was done but before its answer
// arrives, for the rest of the request; and both once more with only that one call failing. Afterwards the shop must be as it was before the act or as it is after it,
// never in between; and when the person presses the button again (the same request), it must be as after one act: nothing lost, nothing twice. Acts: the pairs of test-exact-one-figure-pure.cjs, there and back. Synthetic data only.
// Every table counts, or the test fails; only the audit log, the record of the request and the steps named below are written beside the act and listed with --all.
//   node scripts/test-exact-cut-pure.cjs [part of a pair's name] [--all]
// Without a name this file takes every third pair and the control; -two- and -three- take the others, so that each ends in a few minutes.
const assert = require('node:assert/strict')
const { createExactShop } = require('./harness/exact-shop.cjs')
const { perform } = require('./harness/exact-books.cjs')
const { doTheDiary, aside, minutes, PAIRS, END } = require('./test-exact-one-figure-pure.cjs')

const only = process.argv.slice(2).find((arg) => !arg.startsWith('--')), all = process.argv.includes('--all')
// The state of the shop is every row of every table; numbers made up by chance, the order of the rows and the time of day are left out.
const BESIDE = [[/./, ['audit_logs', 'stock_mutation_receipts']], [/possible-duplicates\/merge$/, ['action_history', 'undo_snapshots']],
  [/\/approval$/, ['inventory_check_sessions', 'inventory_check_events', 'inventory_check_approvals', 'stock_lot_adjustment_operations']]]
const matters = (table, address) => !BESIDE.some(([where, tables]) => where.test(address) && tables.includes(table))
const CHANCE = [[/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '#'], [/\b([0-9a-f]{32,64}|[0-9a-f]{16})\b/g, '#'], [/(\d{4}-\d\d-\d\d)[T ]\d\d:\d\d:\d\d(\.\d+)?Z?/g, '$1'],
  [/\b(\d{8})[- ]\d{6}\b/g, '$1']] // the last: a receipt number holds the second of the sale
let tables = null
const known = new Map() // a row is cleaned once: nearly all of them stay as they are
const clean = (row) => { let text = known.get(row); if (text === undefined) known.set(row, text = CHANCE.reduce((was, [from, to]) => was.replace(from, to), row)); return text }
const stateOf = (world) => {
  tables ??= world.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'quota_usage' AND name NOT LIKE '%fts%'").map((row) => row.name)
  return Object.fromEntries(tables.map((name) => [name, world.rows(`SELECT * FROM "${name}"`).map(({ id, ...row }) => clean(JSON.stringify(row))).sort().join('\n')]))
}
/** The first row that differs, as it is and as it should be, from the place where they part. */
const firstDifference = (state, right, table) => {
  const rows = (text) => new Set(text.split('\n')), is = rows(state[table]), be = rows(right[table]), a = [...is].find((row) => !be.has(row)) ?? '(no such row)', b = [...be].find((row) => !is.has(row)) ?? '(no such row)'
  let at = 0; while (at < a.length && a[at] === b[at]) at += 1
  return `${table}: ${a.slice(Math.max(0, at - 80), at + 60)} | right: ${b.slice(Math.max(0, at - 80), at + 60)}`
}
const apart = (a, b) => Object.keys(a).filter((name) => a[name] !== b[name])
const counts = { acts: 0, cuts: 0, whole: 0, nothing: 0, waited: 0 }

/** `act` with its last writing request sent through `sent(again)`; the requests before it (questions, prices to confirm) go through untouched. */
async function through(shop, act, writes, sent) {
  const { call, key } = shop; let seen = 0, made = 900000
  shop.key = (tag = 'k') => `${tag}-${made += 1}` // the same request numbers in every try
  shop.call = async (method, url, ...rest) => { if (method === 'GET') return call(method, url, ...rest); seen += 1; const again = () => call(method, url, ...rest); return seen === writes ? sent(again, `${method} ${url}`) : again() }
  try { return { answer: await perform(shop, act), writes: seen } } finally { shop.call = call; shop.key = key }
}
async function cutEverywhere(shop, act, name, problems, sameWorker = false) {
  const { world } = shop
  let calls = 0, writes = 0, before, whole
  await aside(shop, async () => { writes = (await through(shop, act, 0)).writes }, sameWorker)
  if (!writes) return
  await aside(shop, async () => {
    await through(shop, act, writes, async (again) => { before = stateOf(world); const { db } = world.live(), from = db.calls, answer = await again(); calls = db.calls - from; return answer })
    whole = stateOf(world)
  }, sameWorker)
  counts.acts += 1
  for (let at = 1; at <= calls; at += 1) for (const [done, once] of [[false, false], [true, false], [false, true], [true, true]]) await aside(shop, async () => {
    let address = '', said = null
    const say = (text, where = [], state = null) => problems.push({ name, text, row: state && where.some((part) => matters(part, address)) ? firstDifference(state, whole, where.find((part) => matters(part, address))) : '', where: where.join(', '), hard: where.some((part) => matters(part, address)), at: `${once ? 'only ' : ''}${done ? 'after' : 'before'} call ${at} of ${calls}` })
    counts.cuts += 1
    try {
      await through(shop, act, writes, async (again, asked) => {
        address = asked
        const { db } = world.live(); db.cut = { at: db.calls + at, done, once }
        const first = await again(); db.cut = null
        const middle = stateOf(world), missing = apart(middle, whole), moved = apart(middle, before).some((table) => matters(table, address))
        if (!missing.length) counts.whole += 1
        else if (!moved && missing.some((table) => matters(table, address))) { counts.nothing += 1; if (first.status < 300) say(`${address} answers ${first.status} although nothing was kept`, ['sales']) }
        else if (!act.act.startsWith('approve')) say(`${address} stops half-way`, missing, middle) // a count is approved product by product, and its answer says which are done
        said = await again()
        // A stock request that was cut off frees itself after two minutes; until then it answers that it is still being saved.
        if (said.status >= 300 || said.json?.failed?.length) { world.clockMs += 180_000; const later = await again(); if (later.status < 300 && !later.json?.failed?.length) counts.waited += 1; said = later }
        return said
      })
    } catch (error) { if (!said || said.status < 300) say(`the act fails: ${error.message.slice(0, 200)}`) } finally { world.live().db.cut = null }
    if (!said) return
    const end = stateOf(world), wrong = apart(end, whole), code = `${said.status}${said.json?.code ? ` ${said.json.code}` : ''}`
    if (wrong.length) say(`${address}, sent again (${code}), does not end as one act`, wrong, end)
    else if (said.status >= 300) say(`${address}, sent again, says ${code} although it is done`, /^POST \/api\/(sales|returns)/.test(address) ? ['the cashier would ring it up twice'] : [])
  }, true)
}

async function main(part = 0) {
  const shop = await createExactShop({ wholeClock: true }), problems = [], started = Date.now()
  await shop.world.run(async () => {
    await doTheDiary(shop, {})
    // Promotions are sales like the others.
    for (const pair of PAIRS.filter((p) => !p.name.includes('sold and cancelled')).filter((p, at) => (only ? p.name.includes(only) : at % 3 === part))) await aside(shop, async () => {
      for (const act of minutes(pair.first ?? [], 0)) await perform(shop, act)
      for (const act of [...minutes(pair.there, 20), ...minutes(pair.back, 40)]) { await cutEverywhere(shop, act, `${pair.name}: ${act.act}`, problems); await perform(shop, act) }
      shop.at(END)
    })
  })
  // The control: with every group of statements sent in two halves, a sale must be found half done.
  const halves = []
  const control = !only && part === 0
  if (control) await shop.world.run(async () => {
    await doTheDiary(shop, { compare: false })
    const { db } = shop.world.live(), whole = db.batch.bind(db)
    db.batch = async (list) => { const half = list.length >> 1; return half ? [...await whole(list.slice(0, half)), ...await whole(list.slice(half))] : whole(list) }
    for (const act of minutes(PAIRS.find((p) => p.name === 'a sale, cancelled').there, 20)) await cutEverywhere(shop, act, 'control', halves, true)
  })
  shop.world.dispose()
  assert.ok(!control || halves.some((p) => p.hard), 'the control: a sale saved in two halves is not seen')
  const by = new Map(); for (const p of problems) { const key = `${p.text.replace(/\/[0-9a-f-]{36}|\/\d+/g, '/:id')}${p.where ? ` (${p.where})` : ''}`; if (!by.has(key)) by.set(key, []); by.get(key).push(p) }
  console.log(`${counts.acts} acts cut at ${counts.cuts} places: ${counts.nothing} times nothing was kept, ${counts.whole} times all of it, ${counts.waited} times the request had to wait two minutes; ${Math.round((Date.now() - started) / 1000)} s`)
  for (const [text, list] of by) if (list[0].hard || all) console.log(`${list[0].hard ? 'NOT RIGHT' : 'SMALLER  '}  ${text}: ${list.length} times, ${[...new Set(list.map((p) => `${p.name}, ${p.at}`))].slice(0, all ? 99 : 2).join('; ')}${list[0].row ? `\n           ${list[0].row}` : ''}`)
  const hard = problems.filter((p) => p.hard).length
  assert.ok(counts.acts && counts.nothing && counts.whole, 'nothing was cut')
  assert.equal(hard, 0, `${hard} cuts leave an act half done`)
  console.log(`PASS every act is whole or untouched at every cut, and done once only when sent again; ${problems.length - hard} smaller matters, listed with --all`)
}
const run = (part) => main(part).catch((error) => { console.error(error.code === 'ERR_ASSERTION' ? error.message : error); process.exit(1) })
module.exports = { run }
if (require.main === module) run(0)
