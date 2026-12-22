// Inventory list reads (GET /api/inventory/products/search and /bootstrap) behind the read switch inventory_seek.
// ON, the list is read by the seek-page statement and the facets by one materialized scan; it must answer exactly what the default statements answer with the switch OFF.
// OFF, the statements executed are the base commit's: their texts are pinned below (a hash per URL of the statement list, recorded from the commit before the switch existed).
// Fixture: families tying on the name (case twins), a header with children, an inactive child that still holds stock, an inactive child without stock, a blank-named root with a child,
// a family that straddles a page boundary, brands and categories that differ only in case, a Khmer-named product, an inactive product with stock whose brand and category no active product has,
// a name that starts with a space.
// Mutants planted and killed: the switch ignored on either route (the ON statements run with the switch OFF), the page total taken from the page, a facet count taken from the page,
// the seek order differing from the default order on a name tie, the page rows losing the filter, a brand folded on its text, a blank name counted as an initial, the distinct lists tying
// on the value, an initial counting its groups, an initial taken from the untrimmed name, the bootstrap fallback lists reading active rows only.
//
// Run: node scripts/test-inventory-list-reads-parity-pure.cjs
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { createInvApp } = require('./harness/inv-app.cjs')

let checks = 0
function check(label, cond) { assert.ok(cond, `FAIL: ${label}`); checks++; console.log(`  ok  ${label}`) }

const NAMES = ['Powder Foundation', 'Powder Brush', 'Powder Puff', 'Rose Serum', 'Aloe Gel', 'Aloe Toner', 'Berry Balm', 'Cocoa Butter', 'Dew Mist', 'Eye Pencil', 'Face Wash', 'Gloss Pink',
  'Hair Oil', 'Ink Liner', 'Jade Roller', 'Kohl Black', 'Lip Tint', 'Mascara Long', 'Nail Polish', 'Oat Scrub', 'Primer Silk', 'Quartz Comb', 'Rouge Pot', 'Soap Bar', 'Tonic Water']
const BRANDS = ['Alpha', 'ALPHA', 'Beta', 'beta ', 'Gamma']
const CATEGORIES = ['Face', 'Lip', 'face', 'Hair', 'Eye']
const KHMER = 'កាហ្វេ'

function seed(raw, seedStockFixture) {
  seedStockFixture(raw.db, () => {
    // legacy rows: an inactive product that still holds stock (the guards forbid creating one today)
    for (const name of ['product_insert_stock_0242', 'branch_stock_insert_active_0242']) raw.db.exec(`DROP TRIGGER IF EXISTS ${name}`)
    const insert = (id, name, { parent = null, group = 0, active = 1, stock = 4, brand = 'Alpha', category = 'Face', created = '2026-09-05 08:00:00' } = {}) => {
      raw.prepare(`INSERT INTO products(id,name,sku,barcode,brand,category,stock_quantity,low_stock_threshold,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active,is_group,parent_id,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,3,9.5,38000,4,16000,?,?,?,?,?)`).run([id, name, `SKU${id}`, `88500000${id}`, brand, category, stock, active, group, parent, created, created])
      if (stock > 0) raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,?)').run([id, 1 + (id % 2), stock])
    }
    NAMES.forEach((name, index) => {
      const stock = index % 5 === 0 ? 0 : index % 5 === 1 ? 2 : 9
      insert(100 + index, name, { stock, brand: BRANDS[index % BRANDS.length], category: CATEGORIES[index % CATEGORIES.length], created: `2026-09-${String(1 + (index % 7)).padStart(2, '0')} 08:00:00` })
    })
    insert(130, 'rose serum', { stock: 3, brand: 'Beta', category: 'Lip' })
    insert(131, 'ROSE SERUM', { stock: 0, brand: 'beta', category: 'Lip', active: 0 })
    insert(132, 'Aloe Gel', { stock: 5, brand: 'Gamma' })
    insert(140, 'Header Kit', { group: 1, stock: 0 })
    insert(141, 'Header Kit Red', { parent: 140, stock: 6 })
    insert(142, 'Header Kit Blue', { parent: 140, stock: 3, active: 0 })
    insert(143, 'Header Kit Gold', { parent: 140, stock: 0, active: 0 })
    insert(144, 'Header Kit Pink', { parent: 140, stock: 1 })
    insert(150, '', { stock: 4 })
    insert(151, 'Blank Child', { parent: 150, stock: 4 })
    insert(180, '', { stock: 2 })
    insert(181, '', { stock: 3 })
    insert(152, 'Aloe Child', { parent: 104, stock: 2 })
    insert(153, 'Powder Child', { parent: 100, stock: 2, active: 0 })
    insert(190, 'Zeta Cream', { brand: 'zeta', category: 'ruby' })
    insert(191, 'Zeta Lotion', { brand: 'Zeta', category: 'Ruby' })
    insert(160, 'Zinc Salve', { stock: 0, active: 0 })
    insert(161, 'Zinc Salve', { stock: 7, active: 0 })
    insert(170, 'Khmer Soap', { stock: 2 })
    insert(192, 'Yarrow Salve', { stock: 6, active: 0, brand: 'Omega', category: 'Opal' })
    insert(193, ' Quince Gel', { stock: 3 })
    raw.prepare(`INSERT INTO products(id,name,sku,barcode,brand,category,stock_quantity,is_active,created_at,updated_at) VALUES(171,'${KHMER}','SKU171','885000171','Alpha','Face',3,1,'2026-09-05 08:00:00','2026-09-05 08:00:00')`).run()
    raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(171,2,3)').run()
  })
}

const makeApp = (sourceEdits = {}, on = false) => {
  const app = createInvApp({ mount: { '/api/inventory': 'routes/inventory.ts' }, seed, sourceEdits })
  if (on) app.setSwitch('inventory_seek', 'on')
  return app
}
const oldApp = makeApp()
const newApp = makeApp({}, true)

const SHAPES = []
function buildShapes(total) {
  for (const [size, pages] of [[1, [1, 2, Math.ceil(total / 2), total, total + 1]], [2, [1, 2, 3, 4, 5, 6]], [5, [1, 2, 3, 4, 5, 6, 7, 8, 9]], [7, [1, 2, 3, 4, 5, 6, 7, 8, 9]], [50, [1, 2]], [100, [1, 2]]]) {
    for (const page of pages) SHAPES.push(`page=${page}&pageSize=${size}`)
  }
  SHAPES.push('page=1&pageSize=3&metadata=0', 'page=2&pageSize=3&metadataOnly=1', 'page=12&pageSize=3')
  for (const extra of ['query=powder', 'query=aloe', 'query=rose', 'query=88500000105', 'query=zzzz', `query=${encodeURIComponent(KHMER)}`, 'query=header', 'query=soap', 'brand=Alpha', 'brand=beta', 'category=Face', 'category=Lip,Hair', 'stockState=out',
    'stockState=low', 'stockState=in_stock', 'groupState=parent', 'groupState=variant', 'groupState=standalone', 'groupState=grouped', 'initial=A', 'initial=P', 'branchId=1', 'branchId=2', 'branchId=2&stockState=low',
    'issueState=low_stock', 'issueState=out_of_stock', 'brand=Omega', 'category=Opal', 'initial=Q', 'query=quince']) {
    SHAPES.push(`page=1&pageSize=7&${extra}`, `page=2&pageSize=4&${extra}`)
  }
  SHAPES.push(`page=1&pageSize=1&query=${encodeURIComponent(KHMER)}`, `page=1&pageSize=100&query=${encodeURIComponent(KHMER)}`)
}

// The statement lists of the base commit (the switch did not exist), one hash per URL, flags reads left out (the base had none).
// Asked with salesFigures=1: without it the page metrics read no sales ledger (test-inventory-sales-figures-pure.cjs), so the base statement list is the figures one.
const PIN_URLS = ['/api/inventory/products/search?page=1&pageSize=7&sort=name_asc&salesFigures=1', '/api/inventory/products/search?page=1&pageSize=7&query=powder&salesFigures=1', '/api/inventory/products/search?page=1&pageSize=3&metadata=0&salesFigures=1',
  '/api/inventory/bootstrap?page=1&pageSize=5&salesFigures=1', '/api/inventory/bootstrap?page=2&pageSize=4&brand=Alpha&salesFigures=1']
const BASE_PINS = {
  // re-recorded 3 Dec 2026 (f29m1w): the metrics statement now also selects the four discount figures the ledger already yields; every other statement text is the base commit's.
  [PIN_URLS[0]]: '007d7b0a56a1a0ae', [PIN_URLS[1]]: '949956c47761bec7', [PIN_URLS[2]]: 'd5bd68797af1b5e8', [PIN_URLS[3]]: 'a8694b6f8d926b3d', [PIN_URLS[4]]: 'f8ec8e26995df8cb',
}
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

async function run(app, path) {
  app.clearCaches()
  const response = await app.get(path)
  // the two worlds are seeded a second apart: the branches' own created_at is not a list read
  const json = response.json && response.json.branches ? { ...response.json, branches: response.json.branches.map(({ created_at, ...branch }) => branch) } : response.json
  return { status: response.status, text: JSON.stringify(json), json }
}

async function compareAll(candidate) {
  const bad = []
  for (const shape of SHAPES) {
    for (const route of ['products/search', 'bootstrap']) {
      const url = `/api/inventory/${route}?${shape}`
      const expected = await run(oldApp, url)
      const got = await run(candidate, url)
      if (expected.status !== 200 || got.status !== expected.status || got.text !== expected.text) bad.push(url)
    }
  }
  return bad.length ? bad : null
}

;(async () => {
  const total = (await run(oldApp, '/api/inventory/products/search?page=1&pageSize=1')).json.total
  buildShapes(total)
  const bad = await compareAll(newApp)
  if (bad) console.log(bad.slice(0, 12))
  check(`every list shape (${SHAPES.length} x search and bootstrap, page sizes 1 to 100, a Khmer term) answers the same bytes ON as OFF`, bad === null)

  const sample = (await run(oldApp, '/api/inventory/products/search?page=1&pageSize=50')).json
  const pageTwo = (await run(oldApp, '/api/inventory/products/search?page=2&pageSize=5')).json
  check('control: a page carries a header child, an inactive child holding stock and a case-twin family', sample.items.some((row) => row.parent_id === 140) && sample.items.some((row) => row.id === 161)
    && sample.items.some((row) => row.id === 130) && !sample.items.some((row) => row.id === 143))
  check('control: pagination really pages and the last page is partial', pageTwo.totalPages > 2 && pageTwo.total === sample.total)
  const khmer = (await run(newApp, `/api/inventory/products/search?page=1&pageSize=20&query=${encodeURIComponent(KHMER)}`)).json
  check('control: the Khmer term finds product 171 and nothing else', khmer.items.length === 1 && khmer.items[0].id === 171)
  const tail = (await run(newApp, `/api/inventory/products/search?page=${total}&pageSize=1`)).json
  check('control: page size 1 reads the last family on its last page and none past it', tail.items.length >= 1 && (await run(newApp, `/api/inventory/products/search?page=${total + 1}&pageSize=1`)).json.items.length === 0)
  const mark = newApp.mark()
  await run(newApp, '/api/inventory/products/search?page=1&pageSize=7&sort=none')
  check('control: ON runs the seek statement', newApp.since(mark).some((sql) => /page_candidates AS MATERIALIZED/.test(sql) && /INDEXED BY idx_products_parent_pg/.test(sql)))
  const markBoot = newApp.mark()
  await run(newApp, '/api/inventory/bootstrap?page=1&pageSize=5')
  check('control: ON reads the facets and the bootstrap lists from one materialized scan', newApp.since(markBoot).filter((sql) => /WITH pop AS MATERIALIZED/.test(sql)).length === 1 && !newApp.since(markBoot).some((sql) => /SELECT DISTINCT trim\(brand\)/.test(sql)))
  const markOff = oldApp.mark()
  await run(oldApp, '/api/inventory/bootstrap?page=1&pageSize=5')
  check('control: OFF runs the default statements', !oldApp.since(markOff).some((sql) => /page_candidates AS MATERIALIZED|WITH pop AS MATERIALIZED/.test(sql)) && oldApp.since(markOff).some((sql) => /SELECT DISTINCT trim\(brand\)/.test(sql)))

  const offPins = await statementPins(oldApp)
  check('OFF: the statements of every pinned URL are the base commit\'s',PIN_URLS.every((url) => offPins[url] === BASE_PINS[url]))

  const PARITY_MUTANTS = [
    ['the page total is taken from the page, not from the population', { 'routes/inventory.ts': [['    total: pagedResult.total,\n', '    total: items.length,\n']] }],
    ['a facet count is taken after the page cut', { 'routes/inventory.ts': [['    initials: metadata.initials,\n', "    initials: metadata.initials.map((entry) => ({ ...entry, count: items.filter((row) => String(row.name || '').trim().slice(0, 1).toUpperCase() === entry.key).length })),\n"]] }],
    ['the seek order differs from the default order on a name tie', { 'routes/inventory.ts': [['      familyOrderSql: effectiveFamilyOrderSql,\n', '      familyOrderSql: seekRead ? `${effectiveFamilyOrderSql}, family_root_id DESC` : effectiveFamilyOrderSql,\n']] }],
    ['the facets lose the filter', { 'routes/inventory.ts': [['      WHERE ${filters.where.join(\' AND \')}\n      GROUP BY b, c, i', '      WHERE 1 = 1\n      GROUP BY b, c, i']] }],
    ['a brand folds on its case, not its text', { 'routes/inventory.ts': [['GROUP BY lower(b)\n    UNION ALL SELECT \'category\'', 'GROUP BY b\n    UNION ALL SELECT \'category\'']] }],
    ['a blank name counts as an initial', { 'routes/inventory.ts': [["FROM pop WHERE COALESCE(i, '') != '' GROUP BY i", 'FROM pop GROUP BY i']] }],
    ['the distinct lists tie on the value, not on the first product', { 'routes/inventory.ts': [['ORDER BY kind, sort_key, first_id', 'ORDER BY kind, sort_key, value']] }],
    ['an initial counts its groups, not its products', { 'routes/inventory.ts': [["SELECT 'initial', i, i, SUM(n), NULL", "SELECT 'initial', i, i, COUNT(*), NULL"]] }],
    ['REV6-I3 the initial is taken from the untrimmed name', { 'routes/inventory.ts': [['substr(trim(p.name), 1, 1) AS i', 'substr(p.name, 1, 1) AS i']] }],
    ['REV6-I4 the bootstrap fallback lists read active rows only', { 'routes/inventory.ts': [["readPopulationFacets(db, { joins: [], where: [`(p.is_active = 1 OR ${productHasStockSql('p')})`], params: {} }, true)", "readPopulationFacets(db, { joins: [], where: ['p.is_active = 1'], params: {} }, true)"]] }],
  ]
  for (const [label, edits] of PARITY_MUTANTS) check(`mutant killed: ${label}`, (await compareAll(makeApp(edits, true))) !== null)

  const IGNORED_SWITCH_MUTANTS = [
    ['the switch is ignored by the list route (ON statements with the switch OFF)', { 'routes/inventory.ts': [["c.req.query(), await readSwitch(c.env, 'inventory_seek')))", 'c.req.query(), true))']] }],
    ['the switch is ignored by the bootstrap route (ON statements with the switch OFF)', { 'routes/inventory.ts': [["const seek = await readSwitch(c.env, 'inventory_seek')", 'const seek = true']] }],
  ]
  for (const [label, edits] of IGNORED_SWITCH_MUTANTS) {
    const pins = await statementPins(makeApp(edits))
    check(`mutant killed: ${label}`, PIN_URLS.some((url) => pins[url] !== BASE_PINS[url]))
  }

  const boot = (await run(newApp, '/api/inventory/bootstrap?page=1&pageSize=5')).json
  check('control: the bootstrap lists keep case variants apart in scan order, the page facets fold them', boot.filters.brands.includes('zeta') && boot.filters.brands.includes('Zeta') && boot.filters.brands.indexOf('zeta') < boot.filters.brands.indexOf('Zeta')
    && boot.products.filters.brands.filter((brand) => brand.toLowerCase() === 'zeta').length === 1)
  console.log(`\n${checks} checks passed`)
})().catch((e) => { console.error(e); process.exit(1) })
