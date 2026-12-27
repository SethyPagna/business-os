// The Sales page's search finds a sale by the texts of its lines and of their products. Over every sale it reads the products that hold a word once (`productsOnce`), else one product for each line it meets.
//
//   1. both forms find the same sales, on random shops: Khmer names, renamed, removed and missing products, lines without a product, brands known by a short form, words over two texts, 1 to 3 words, commas,
//      AND and OR, with and without the right to see phone numbers
//   2. the hidden check: a plain walk over all lines in JavaScript finds no sale that the search leaves out
//   3. the plan: the products are read once for a word, the lines through their sale
//
// Run (from cloudflare/): node scripts/test-sales-search-lines-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const { build, replaceOnce, OPEN, CLOSED, freshDb } = require('./harness/phone_route_slices.cjs')

let state = 20261228
const random = (n) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % n }
const pick = (list) => list[random(list.length)]
const some = (list, most) => Array.from({ length: 1 + random(most) }, () => pick(list)).join(' ')

const WORDS = ['Serum', 'serum', 'Night', 'cream', 'Cream', 'Balm', 'sun', 'Sunscreen', 'SPF50', '50ml', 'សាប៊ូ', 'ក្រែម', 'ថែរក្សា', 'café', 'Rosé', 'a', 'B5', '100%', 'x_y', "l'oreal", 'e.l.f.']
const BRANDS = ['Real Techniques', 'The Ordinary', 'e.l.f.', 'COSRX', 'សុខា', 'Laneige', '', null]
const NAMES = ['Dara', 'Sophea', 'សុភា', 'Walk-in', 'Cream Lover', '012 345 678', null]
const QUERIES = [...WORDS, 'rt', 'elf', 'ordinary', 'laneige', 'SKU-1', '885', '88500', '12', '012', 'dara', 'សុខ', 'ក្រ', 'er', '%', '_', "'", 'techniques serum', 'zzz', '៨៨៥']

function shop(normalize) {
  const products = []
  const db = freshDb(normalize, ({ addSale }) => { for (let id = 1; id <= 120; id += 1) addSale(id, `R${1000 + id}`, { name: pick(NAMES) ?? '', cashier: pick(['Admin', 'SOKHA2', 'Serum Seller']), notes: random(6) ? null : some(WORDS, 2), phone: random(3) ? '' : '012 345 678' }) })
  db.exec('DELETE FROM sale_items; DELETE FROM products; CREATE INDEX lines_of_sale ON sale_items (sale_id); CREATE INDEX lines_of_product ON sale_items (product_id, sale_id)')
  const product = db.prepare('INSERT INTO products (id, sku, barcode, brand, name_normalized, brand_compact) VALUES (?, ?, ?, ?, ?, ?)')
  const line = db.prepare('INSERT INTO sale_items (sale_id, product_id, product_name, sku) VALUES (?, ?, ?, ?)')
  for (let id = 1; id <= 40; id += 1) {
    const name = some(WORDS, 3), brand = pick(BRANDS)
    products.push({ id, name, sku: random(4) ? `SKU-${id}` : null })
    product.run(id, `SKU-${id}`, random(5) ? String(8850000000000 + id * 37) : null, brand, random(9) ? normalize(name) : null, brand ? normalize(brand).replace(/\s+/g, '') : null)
  }
  for (let sale = 1; sale <= 120; sale += 1) for (let n = random(4); n > 0; n -= 1) {
    const sold = pick(products), kind = random(10)
    // Sold under a name the product no longer has; a line without a product; a product that is gone.
    line.run(sale, kind === 0 ? null : kind === 1 ? 900 + random(9) : sold.id, kind === 2 ? some(WORDS, 2) : kind === 3 ? null : sold.name, sold.sku)
  }
  return db
}
const found = (db, world, search, access, searchMode, productsOnce = true) => {
  const params = {}, where = world.buildSalesSearchWhere({ search, searchMode }, params, access, productsOnce)
  return where ? db.prepare(`SELECT s.id FROM sales s LEFT JOIN customers c ON c.id = s.customer_id WHERE ${where} ORDER BY s.id`).all(params).map((row) => row.id) : null
}
function differences(world, shops) {
  let compared = 0, differing = 0, sales = 0
  for (let turn = 0; turn < shops; turn += 1) {
    const db = shop(world.match.normalizeSearchText)
    for (let n = 0; n < 150; n += 1) {
      const text = Array.from({ length: 1 + random(3) }, () => pick(QUERIES)).join(pick([' ', ' ', ', '])), access = random(3) ? OPEN : CLOSED, mode = random(3) ? 'AND' : 'OR'
      const [now, then] = [found(db, world, text, access, mode), found(db, world, text, access, mode, false)]
      compared += 1; sales += then?.length ?? 0
      if (JSON.stringify(now) !== JSON.stringify(then)) differing += 1
    }
    db.close()
  }
  return { compared, differing, sales }
}

const world = build()
const answer = differences(world, 12)
assert.equal(answer.differing, 0, `${answer.differing} of ${answer.compared} searches differ`)
assert.ok(answer.sales > 20000, `the searches find sales (${answer.sales})`)
console.log(`ok  ${answer.compared} searches find the same sales in both forms (${answer.sales} found)`)

// 2. one plain word, walked by hand
{
  const db = shop(world.match.normalizeSearchText)
  const lines = db.prepare('SELECT i.sale_id, i.product_name, i.sku, p.barcode, p.brand, p.name_normalized, p.brand_compact FROM sale_items i LEFT JOIN products p ON p.id = i.product_id').all()
  let walked = 0
  for (const word of ['cream', 'serum', '885', 'សាប៊ូ', 'laneige', 'sku-1']) {
    const sales = new Set(found(db, world, word, OPEN, 'AND'))
    for (const { sale_id: sale, ...texts } of lines) if (Object.values(texts).some((text) => String(text ?? '').toLowerCase().includes(word))) { walked += 1; assert.ok(sales.has(sale), `sale ${sale} holds "${word}" and is not found`) }
  }
  assert.ok(walked > 100, String(walked))
  console.log(`ok  ${walked} lines that hold the word: the sale of each is found`)

  // 3. the plan
  const params = {}, where = world.buildSalesSearchWhere({ search: 'cream' }, params, OPEN, true)
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT s.id FROM sales s LEFT JOIN customers c ON c.id = s.customer_id WHERE ${where}`).all(params).map((row) => row.detail)
  assert.equal(plan.filter((step) => /sip/.test(step)).join(), 'SCAN sip', plan.join(' | '))
  assert.ok(plan.some((step) => /^LIST SUBQUERY/.test(step)) && plan.some((step) => /SEARCH sis USING INDEX lines_of_sale/.test(step)), plan.join(' | '))
  console.log('ok  the products are read once for a word, the lines through their sale')

  // More words than three: a pass over the products for each would cost more than it saves.
  assert.ok(!/LEFT JOIN products/.test(world.buildSalesSearchWhere({ search: 'cream serum balm' }, {}, OPEN, true)))
  assert.ok(/LEFT JOIN products/.test(world.buildSalesSearchWhere({ search: 'cream serum balm night' }, {}, OPEN, true)))
  assert.equal(world.buildSalesSearchWhere({ search: 'cream' }, {}, OPEN), world.buildSalesSearchWhere({ search: 'cream' }, {}, OPEN, false))
}

const MUTANTS = {
  'the product is not asked': (source) => source.replace(/ OR sis\.product_id IN \(SELECT sip\.id FROM products sip WHERE \$\{test\.replace\('ITEM_TEXT', productText\)\}\)/, ''),
  'the name the line was sold under is not asked': replaceOnce('lineText = concatBalanced(lineParts)', 'lineText = lineParts[1]'),
  'the barcode is not asked': replaceOnce('productText = concatBalanced(productParts)', 'productText = concatBalanced(productParts.slice(1))'),
  'the brand in one word is not asked': replaceOnce('productText = concatBalanced(productParts)', 'productText = concatBalanced(productParts.slice(0, 3))'),
}
for (const [label, sales] of Object.entries(MUTANTS)) {
  const source = require('./harness/phone_route_slices.cjs').readSrc('routes/sales.ts')
  assert.notEqual(sales(source), source, label)
  const caught = differences(build({ sales }), 3)
  assert.ok(caught.differing > 0, `control not caught: ${label}`)
  console.log(`ok  control caught: ${label} (${caught.differing} of ${caught.compared})`)
}
console.log('PASS test-sales-search-lines-pure')
