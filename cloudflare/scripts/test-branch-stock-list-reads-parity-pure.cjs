// The branch stock list (GET /api/branches/:id/stock, paged) behind the read switch inventory_seek.
// ON, a list with no typed text is read by the seek-page statement and the "has any stock" figures ride the family stats statement; every body must equal what the default statements
// answer with the switch OFF (list, total, totalPages and every summary figure, byte for byte). OFF, the statements executed are the base commit's: pinned below as a hash per URL.
// Fixture: branches with stock (1, 2) and without any stock row (3), a product stocked in two branches, zero quantities and quantities at the out threshold (a negative quantity is refused by the table), products with no row at a branch, inactive children
// holding stock, a header with children, name ties (case twins), a blank-named root, a Khmer name, costs that make a float sum order-sensitive, a catalog cost unknown, a purchase cost differing from the catalog cost.
// A header holds stock at branch 1 (the fold must count it like any row); typed text must run the same statements ON as OFF (the seek page costs far more rows with a search).
// Mutants planted and killed: the switch ignored, the fold dropped, the fold counting zero rows, the fold pricing at the wrong cost, the page total taken from the page, the seek order tying the other way,
// the fold skipping header rows, the seek page used with typed text.
//
// Run: node scripts/test-branch-stock-list-reads-parity-pure.cjs
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { createInvApp } = require('./harness/inv-app.cjs')

let checks = 0
function check(label, cond) { assert.ok(cond, `FAIL: ${label}`); checks++; console.log(`  ok  ${label}`) }

const NAMES = ['Powder Foundation', 'Powder Brush', 'Powder Puff', 'Rose Serum', 'Aloe Gel', 'Aloe Toner', 'Berry Balm', 'Cocoa Butter', 'Dew Mist', 'Eye Pencil', 'Face Wash', 'Gloss Pink',
  'Hair Oil', 'Ink Liner', 'Jade Roller', 'Kohl Black', 'Lip Tint', 'Mascara Long', 'Nail Polish', 'Oat Scrub', 'Primer Silk', 'Quartz Comb', 'Rouge Pot', 'Soap Bar', 'Tonic Water']
const COSTS = [0.1, 0.07, 1.13, 2.37, 0.333, 4.1, 0.29, 7.77, 0.01, 3.14159]
const QTY1 = [5, 0, 1, 12, 1, 0, 7, 2, 9, 4]
const KHMER = 'កាហ្វេ'

function seed(raw, seedStockFixture) {
  seedStockFixture(raw.db, () => {
    for (const name of ['product_insert_stock_0242', 'branch_stock_insert_active_0242']) raw.db.exec(`DROP TRIGGER IF EXISTS ${name}`)
    raw.db.exec("INSERT OR IGNORE INTO branches(id,name,is_default,is_active) VALUES(3,'Empty',0,1)")
    const insert = (id, name, { parent = null, group = 0, active = 1, cost = 1, purchase = 0, out = 0, low = 3 } = {}) => {
      raw.prepare(`INSERT INTO products(id,name,sku,barcode,brand,category,stock_quantity,low_stock_threshold,out_of_stock_threshold,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,purchase_price_usd,is_active,is_group,parent_id,created_at,updated_at)
        VALUES(?,?,?,?,?,?,0,?,?,9.5,38000,?,16000,?,?,?,?,'2026-09-05 08:00:00','2026-09-05 08:00:00')`).run([id, name, `SKU${id}`, `88500000${id}`, 'Alpha', 'Face', low, out, cost, purchase, active, group, parent])
    }
    const stock = (id, branch, qty) => raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,?)').run([id, branch, qty])
    NAMES.forEach((name, index) => {
      const id = 300 + index
      insert(id, name, { cost: index % 7 === 0 ? null : COSTS[index % COSTS.length], purchase: index % 3 === 0 ? COSTS[(index + 3) % COSTS.length] : 0, out: index % 6 === 0 ? 2 : 0, low: index % 4 === 0 ? 6 : 3 })
      if (index % 9 !== 4) stock(id, 1, QTY1[index % QTY1.length])
      if (index % 4 === 0) stock(id, 2, index % 3 ? 4 : 0)
    })
    insert(330, 'aloe gel', { cost: 0.9 }); stock(330, 1, 5)
    insert(331, 'ALOE GEL', { cost: 0.9, active: 0 }); stock(331, 1, 3)
    insert(332, 'Aloe Gel', { cost: 1.1 }); stock(332, 2, 6)
    insert(340, 'Header Kit', { group: 1, cost: 0.5 }); stock(340, 1, 4)
    insert(341, 'Header Kit Red', { parent: 340, cost: 0.1 }); stock(341, 1, 6); stock(341, 2, 2)
    insert(342, 'Header Kit Blue', { parent: 340, cost: 0.2, active: 0 }); stock(342, 1, 3)
    insert(343, 'Header Kit Gold', { parent: 340, cost: 0.3, active: 0 }); stock(343, 1, 0)
    insert(344, 'Header Kit Pink', { parent: 340, cost: 0.7 }); stock(344, 1, 1)
    insert(350, '', { cost: 2 }); stock(350, 1, 4)
    insert(351, 'Blank Child', { parent: 350, cost: 2 }); stock(351, 1, 4)
    insert(355, '', { cost: 1 }); stock(355, 1, 2)
    insert(356, '', { cost: 1 }); stock(356, 1, 3)
    insert(352, 'Aloe Child', { parent: 304, cost: 0.1 }); stock(352, 1, 2)
    insert(353, 'Zinc Salve', { cost: 0.5, active: 0 }); stock(353, 1, 0)
    insert(354, 'Zinc Salve', { cost: 0.6, active: 0 }); stock(354, 2, 7)
    raw.prepare(`INSERT INTO products(id,name,sku,barcode,brand,category,stock_quantity,is_active,created_at,updated_at) VALUES(371,'${KHMER}','SKU371','885000371','Alpha','Face',3,1,'2026-09-05 08:00:00','2026-09-05 08:00:00')`).run()
    stock(371, 2, 3)
  })
}

const makeApp = (sourceEdits = {}, on = false) => {
  const app = createInvApp({ mount: { '/api/branches': 'routes/branches.ts' }, seed, sourceEdits })
  if (on) app.setSwitch('inventory_seek', 'on')
  return app
}
const oldApp = makeApp()
const newApp = makeApp({}, true)

const STATES = ['', 'positive', 'in_stock', 'healthy', 'zero', 'low', 'out', 'out_of_stock', 'all']
const urlOf = (branch, page, size, state, query) => `/api/branches/${branch}/stock?page=${page}&pageSize=${size}${state ? `&stockState=${state}` : ''}${query ? `&query=${encodeURIComponent(query)}` : ''}`
const SHAPES = []
async function buildShapes() {
  for (const branch of [1, 2, 3, 99]) {
    for (const state of STATES) {
      const first = (await run(oldApp, urlOf(branch, 1, 5, state))).json
      const pages = first.totalPages || 1
      for (const size of branch <= 2 ? [1, 2, 5, 7, 50, 100] : [5]) {
        const last = Math.ceil((first.total || 1) / size)
        for (const page of new Set([1, 2, Math.ceil(last / 2), last, last + 1])) SHAPES.push(urlOf(branch, page, size, state))
      }
      void pages
    }
  }
  for (const query of ['aloe', 'zzzz', 'header', 'powder', '88500000300', KHMER]) for (const branch of [1, 2, 3]) SHAPES.push(urlOf(branch, 1, 7, '', query), urlOf(branch, 2, 3, 'zero', query))
}

const PIN_URLS = [urlOf(1, 1, 5, ''), urlOf(2, 2, 3, 'zero'), urlOf(1, 1, 7, '', 'aloe'), urlOf(3, 1, 5, 'out')]
const BASE_PINS = { [PIN_URLS[0]]: '69c1295cd703e174', [PIN_URLS[1]]: '9dc2059d40a26800', [PIN_URLS[2]]: '6baab7e6f97a17a9', [PIN_URLS[3]]: 'd24ad73458924ceb' }
async function statementPins(app) {
  const out = {}
  for (const url of PIN_URLS) {
    app.clearCaches()
    const mark = app.mark()
    await app.get(url)
    const sql = app.since(mark).filter((statement) => !/system_flags/.test(statement))
    out[url] = crypto.createHash('sha1').update(sql.join('\n--\n')).digest('hex').slice(0, 16)
  }
  return out
}

const TYPED_URLS = [urlOf(1, 1, 7, '', 'aloe'), urlOf(2, 2, 3, 'zero', 'header'), urlOf(1, 1, 5, '', 'powder'), urlOf(2, 1, 20, '', KHMER)]
async function statementsOf(app, urls) {
  const lists = []
  for (const url of urls) {
    app.clearCaches()
    const mark = app.mark()
    await app.get(url)
    lists.push(app.since(mark).filter((statement) => !/system_flags|AS positive_products|WITH matched AS/.test(statement)))
  }
  return lists
}

async function run(app, path) {
  app.clearCaches()
  const response = await app.get(path)
  return { status: response.status, text: JSON.stringify(response.json), json: response.json }
}

async function compareAll(candidate) {
  const bad = []
  for (const url of SHAPES) {
    const expected = await run(oldApp, url)
    const got = await run(candidate, url)
    if (expected.status !== 200 || got.status !== expected.status || got.text !== expected.text) bad.push(url)
  }
  return bad.length ? bad : null
}

;(async () => {
  await buildShapes()
  const bad = await compareAll(newApp)
  if (bad) console.log(bad.slice(0, 12))
  check(`every branch stock shape (${SHAPES.length}: 4 branches, ${STATES.length} stock states, page sizes 1 to 100, first / middle / last / past-the-end pages, typed text) answers the same bytes ON as OFF`, bad === null)

  const one = (await run(oldApp, urlOf(1, 1, 100, ''))).json
  const two = (await run(oldApp, urlOf(2, 1, 100, ''))).json
  const none = (await run(oldApp, urlOf(3, 1, 100, ''))).json
  check('control: branch 1 lists a header child and a family with an inactive child holding stock, and its summary has positive stock', one.items.some((row) => row.id === 341) && one.summary.positive_products > 0 && one.summary.positive_value_usd > 0)
  check('control: a product stocked in two branches lists in both', one.items.some((row) => row.id === 341) && two.items.some((row) => row.id === 341))
  check('control: the branch with no stock rows lists nothing and sums to zero', none.items.length === 0 && none.total === 0 && none.summary.positive_products === 0 && none.summary.total_products === 0)
  const negative = (await run(oldApp, urlOf(1, 1, 100, 'out'))).json
  check('control: zero quantities and quantities at or under the out threshold are in the out list', negative.items.some((row) => row.branch_quantity > 0 && row.branch_quantity <= row.out_of_stock_threshold) && negative.items.some((row) => row.branch_quantity === 0))
  check('control: the unknown-cost figure is not zero', one.summary.positive_stock_value_unknown_products > 0)
  const khmer = (await run(newApp, urlOf(2, 1, 20, '', KHMER))).json
  check('control: the Khmer term finds product 371 at branch 2', khmer.items.length === 1 && khmer.items[0].id === 371)

  let mark = newApp.mark()
  await run(newApp, urlOf(1, 1, 5, ''))
  check('control: ON runs the seek statement and no separate positive statement', newApp.since(mark).some((sql) => /page_candidates AS MATERIALIZED/.test(sql)) && !newApp.since(mark).some((sql) => /AS positive_products/.test(sql) && !/WITH matched/.test(sql)))
  mark = oldApp.mark()
  await run(oldApp, urlOf(1, 1, 5, ''))
  check('control: OFF runs the default statements', !oldApp.since(mark).some((sql) => /page_candidates AS MATERIALIZED/.test(sql)) && oldApp.since(mark).some((sql) => /AS positive_products/.test(sql) && !/WITH matched/.test(sql)))
  mark = newApp.mark()
  await run(newApp, urlOf(1, 1, 7, '', 'aloe'))
  check('control: ON keeps the default statements for typed text', !newApp.since(mark).some((sql) => /page_candidates AS MATERIALIZED/.test(sql)))

  const offPins = await statementPins(oldApp)
  check('OFF: the statements of every pinned URL are the base commit\'s', PIN_URLS.every((url) => offPins[url] === BASE_PINS[url]))

  const typedOff = await statementsOf(oldApp, TYPED_URLS)
  check('typed text reads its page with the same statements with inventory_seek ON as with it OFF (the summary fold is the one statement the switch changes)', typedOff.every((list) => list.length > 0 && !list.some((sql) => /page_candidates AS MATERIALIZED/.test(sql))) && JSON.stringify(await statementsOf(newApp, TYPED_URLS)) === JSON.stringify(typedOff))
  const COST_MUTANTS = [
    ['REV6-B3 the seek page is used with typed text too', { 'routes/branches.ts': [['    seekPage: seek && !matchRankSql && !rankCteSql && !matchTierSql,', '    seekPage: seek,']] }],
  ]
  for (const [label, edits] of COST_MUTANTS) check(`mutant killed: ${label}`, JSON.stringify(await statementsOf(makeApp(edits, true), TYPED_URLS)) !== JSON.stringify(typedOff))

  const PARITY_MUTANTS = [
    ['REV6-B1 the fold skips group header rows', { 'lib/familyStockStats.ts': [['      FROM matched\n    ) pos', '      FROM matched WHERE is_group = 0\n    ) pos']] }],
    ['the fold is dropped (the figures read zero)', { 'routes/branches.ts': [['(seek ? familyStats : positiveRow)', 'positiveRow']] }],
    ['the fold counts rows holding no stock', { 'lib/familyStockStats.ts': [['SUM(CASE WHEN qty > 0 THEN 1 ELSE 0 END) AS positive_products', 'SUM(CASE WHEN qty >= 0 THEN 1 ELSE 0 END) AS positive_products']] }],
    ['the fold prices at the catalog cost, not the purchase-or-catalog cost', { 'lib/familyStockStats.ts': [['THEN qty * positive_unit_cost END), 0) AS positive_value_usd', 'THEN qty * unit_cost_usd END), 0) AS positive_value_usd']] }],
    ['the fold counts unknown costs among the known ones', { 'lib/familyStockStats.ts': [['AND positive_unit_cost IS NULL THEN 1 ELSE 0 END) AS positive_stock_value_unknown_products', 'AND positive_unit_cost IS NOT NULL THEN 1 ELSE 0 END) AS positive_stock_value_unknown_products']] }],
    ['the page total is taken from the page, not from the population', { 'routes/branches.ts': [['    items,\n    total,\n    page,', '    items,\n    total: items.length,\n    page,']] }],
    ['the seek order ties the other way on a name tie', { 'routes/branches.ts': [["buildFamilyRelevanceOrderSql('family_name ASC', {", "buildFamilyRelevanceOrderSql(seek ? 'family_name ASC, family_root_id DESC' : 'family_name ASC', {"]] }],
  ]
  for (const [label, edits] of PARITY_MUTANTS) check(`mutant killed: ${label}`, (await compareAll(makeApp(edits, true))) !== null)

  const pins = await statementPins(makeApp({ 'routes/branches.ts': [["const seek = await readSwitch(c.env, 'inventory_seek')", 'const seek = true']] }))
  check('mutant killed: the switch is ignored (ON statements with the switch OFF)', PIN_URLS.some((url) => pins[url] !== BASE_PINS[url]))
  console.log(`\n${checks} checks passed`)
})().catch((e) => { console.error(e); process.exit(1) })
