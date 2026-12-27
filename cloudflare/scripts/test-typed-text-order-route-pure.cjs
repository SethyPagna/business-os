// Read switch products_text_order_js through the real routes: a text the server matches itself answers the same bytes with it on and off (the order alone is proven in test-typed-text-order-pure.cjs).
//
//   1. Every kind of typed list a screen asks for: words, Khmer, part of a word, barcodes, two groups (AND, OR), filters, sorts, page steps, the till's opening, a text nobody matches.
//   2. Nothing is hidden: the pages of a word together list every product that carries it, counted apart from the search.
//   3. Reads it must leave alone: the till's own matches, a list with nothing typed, the Inventory Check list, a role that sees pictures only.
//   4. A failed read runs the statement, and the log says so.
//   5. Controls: a list cut at the limit and a lost last page are caught.
//
// Run: node scripts/test-typed-text-order-route-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const { createInvApp } = require('./harness/inv-app.cjs')

const NAMES = ['Rose Serum', 'rose serum', ' Rose Serum ', 'Aloe Gel', 'ក្រែមលាបមុខ', 'ក្រែមលាបមុខ ', 'សាប៊ូ Rose', 'Éclat Serum', 'éclat', 'Zinc', 'Serum', 'Mask', '😀 Rose Kit', 'Ｗide']
const COUNT = 260
function world(sourceEdits = {}) {
  return createInvApp({
    sourceEdits,
    mount: { '/api/products': 'routes/products.ts' },
    seed(raw, seedStockFixture) {
      seedStockFixture(raw.db, () => {
        const insert = raw.db.prepare(`INSERT INTO products(id,name,sku,barcode,brand,category,stock_quantity,low_stock_threshold,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active,parent_id,discount_enabled,discount_type,discount_percent,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,3,9.5,38000,4,16000,?,?,?,'percent',10,?,?)`)
        for (let id = 1; id <= COUNT; id += 1) {
          const name = id % 41 === 0 ? '' : id % 3 === 0 ? NAMES[id % NAMES.length] : `${NAMES[id % NAMES.length]} ${id % 17}`
          const active = id % 13 === 0 ? 0 : 1, stock = active ? id % 5 : 0, created = `2026-09-${String(1 + (id % 7)).padStart(2, '0')} 08:00:00`
          insert.run(id, name, `SKU${id}`, id % 23 === 0 ? '885' : `88500000${id}`, ['Alpha', 'Beta', null][id % 3], ['Face', 'Serum care', 'មុខ', null][id % 4], stock, active, id % 17 === 0 ? id - 1 : null, id % 29 === 0 ? 1 : 0, created, created)
          raw.db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,?)').run(id, stock)
        }
      })
    },
  })
}
const TEXTS = ['serum', 'rose', 'ser', 'ro', 'ក្រែមលាបមុខ', 'ក្រែម', 'éclat', 'eclat', '885', '8850000012', '88500000124', 'SKU77', 'rose serum', 'serum, rose', 'care', 'kit 3', 'zzzz', 'rose 5']
// Two letters, and two words where one is short: no index answers them, so there is no list of matches to start from.
const BY_ROW = ['ro', 'rose serum', 'kit 3', 'rose 5']
const VIEWS = ['page=1&pageSize=20', 'page=2&pageSize=7&sort=name_desc', 'page=1&pageSize=24&sort=name_asc&surface=pos&branchId=1&include=branch_stock,images&familyMetadata=0', 'page=1&pageSize=50&sort=created_desc&include=branch_stock,images,batches,tagged_lots',
  'page=1&pageSize=20&sort=created_asc&brand=Alpha', 'page=1&pageSize=20&stockState=low&branchId=1', 'page=1&pageSize=20&promo=discounted', 'page=9&pageSize=20', 'page=1&pageSize=20&searchMode=OR', 'page=1&pageSize=20&initial=R']
const LISTS = [...TEXTS.flatMap((text) => VIEWS.map((view) => `search?${view}&query=${encodeURIComponent(text)}`)), ...TEXTS.slice(0, 6).map((text) => `bootstrap?page=1&pageSize=24&surface=pos&metadata=0&query=${encodeURIComponent(text)}`)]
const LEAN = /LIMIT @__maxRows/, STATEMENT = (sql) => /^\s*WITH\s+matched AS/.test(sql) && !LEAN.test(sql)

const answers = async (app, list) => {
  app.setSwitch('products_text_order_js', 'off'); app.clearCaches()
  let mark = app.mark()
  const off = await app.get(`/api/products/${list}`), before = app.since(mark)
  app.setSwitch('products_text_order_js', 'on'); app.clearCaches()
  mark = app.mark()
  const on = await app.get(`/api/products/${list}`)
  return { off, on, before, after: app.since(mark) }
}

async function main() {
  const app = world()
  app.setSwitch('catalog_ranked_scope', 'on')
  let lean = 0, found = 0
  for (const list of LISTS) {
    const { off, on, before, after } = await answers(app, list)
    assert.equal(off.status, 200, `${list}: ${off.text.slice(0, 200)}`)
    assert.equal(on.text, off.text, list)
    assert.ok(!before.some((sql) => LEAN.test(sql)), 'off: the statement')
    if (after.some((sql) => LEAN.test(sql))) lean += 1
    if (off.json.total) found += 1
  }
  assert.equal(lean, LISTS.filter((list) => !BY_ROW.some((text) => list.endsWith(`query=${encodeURIComponent(text)}`))).length, 'every list whose text the index answers took the new read')
  assert.ok(found > LISTS.length / 2, `${found} lists show something`)
  console.log(`ok  ${LISTS.length} typed lists (${found} with products): same bytes with the switch on and off, ${lean} of them by the new read`)

  const wanted = app.raw.db.prepare("SELECT id FROM products WHERE is_active = 1 AND (lower(name) LIKE '%rose%')").all().map((row) => row.id)
  const walk = async (application) => {
    const shown = []
    for (let page = 1, pages = 1; page <= pages; page += 1) { const answer = (await application.get(`/api/products/search?page=${page}&pageSize=7&query=rose`)).json; pages = answer.totalPages; shown.push(...answer.items.map((item) => item.id)) }
    return shown
  }
  const missing = (shown) => wanted.filter((id) => !shown.includes(id))
  assert.ok(wanted.length > 40)
  assert.deepEqual(missing(await walk(app)), [], 'every product with the word is on a page')
  console.log(`ok  the pages of one word list all ${wanted.length} products that carry it`)

  for (const list of ['search?page=1&pageSize=20&rankIds=5,9,44&rankTiers=333', 'search?page=1&pageSize=20', 'search?page=1&pageSize=20&brand=Alpha']) {
    const { off, on, after } = await answers(app, list)
    assert.equal(on.text, off.text, list)
    assert.ok(!after.some((sql) => LEAN.test(sql)), `${list} is not a typed text`)
  }
  console.log('ok  the till\'s own matches and lists with nothing typed keep their reads')

  const said = []
  const log = console.error
  console.error = (...args) => said.push(args.join(' '))
  const broken = world({ 'lib/familyPagination.ts': [['SELECT ${columns} FROM matched LIMIT @__maxRows', 'SELECT ${columns} FROM nowhere LIMIT @__maxRows']] })
  broken.setSwitch('catalog_ranked_scope', 'on')
  const failed = await answers(broken, LISTS[0])
  console.error = log
  assert.equal(failed.on.text, failed.off.text)
  assert.ok(failed.after.some(STATEMENT) && said.some((line) => /text order read failed/.test(line)), 'the statement answers, and the log says so')
  console.log('ok  a failed read runs the statement, and the log says so')

  for (const [label, edits] of Object.entries({
    'a list cut at the limit': { 'routes/products.ts': [['const TEXT_ORDER_MAX_ROWS = 2500', 'const TEXT_ORDER_MAX_ROWS = 20']], 'lib/familyPagination.ts': [['if (rows.length > maxRows) return null', 'rows.length = Math.min(rows.length, maxRows)']] },
    'the last page is lost': { 'lib/familyPagination.ts': [['  const items = await pageFamiliesByKeys<T>(opts, keys.slice((page - 1) * pageSize, page * pageSize))\n  return { items, total: keys.length, page, pageSize, totalPages: Math.max(1, Math.ceil(keys.length / pageSize)) }\n}', '  const items = await pageFamiliesByKeys<T>(opts, keys.slice((page - 1) * pageSize, page * pageSize))\n  return { items, total: keys.length, page, pageSize, totalPages: Math.max(1, Math.floor(keys.length / pageSize)) }\n}']] },
  })) {
    const wrong = world(edits)
    wrong.setSwitch('catalog_ranked_scope', 'on'); wrong.setSwitch('products_text_order_js', 'on')
    assert.ok(missing(await walk(wrong)).length > 0, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label}`)
  }
  console.log('PASS test-typed-text-order-route-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
