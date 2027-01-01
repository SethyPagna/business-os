'use strict'
// The made-up shops both versions are asked about, each with its list of questions. A shop is built once, by the OLD version, and saved; both versions then open a copy.
//   large   the shop of the read budget (scripts/read-budget/seed.cjs: 8,652 products, 15,850 sales) with every GET of its catalogue (shapes.cjs)
//   lived   a small shop in which people have worked: random walks over the real addresses (harness/exact-walk.cjs: sales in dollar and riel, tax, points, delivery, returns,
//           exchanges, cancellations, undo, files, merges, counts). Every address is asked about every record it can name and with the search words, filters, pages and
//           periods it reads: the names of the parameters are taken from the running Worker, not typed here, so a new address or filter is asked by itself.
const fs = require('node:fs')
const path = require('node:path')
const { createExactWorld } = require('../harness/exact-world.cjs')
const { createExactShop } = require('../harness/exact-shop.cjs')
const { LIST, routesOf, allRoutes } = require('../harness/exact-routes.cjs')
const { makeWalk, makeConditions, runWalk, random } = require('../harness/exact-walk.cjs')
const { matchRoute } = require('../read-budget/routes.cjs')
const { seedSql, seedContext, ADMIN } = require('../read-budget/seed.cjs')
const { getShapes } = require('../read-budget/shapes.cjs')
const { loadBudgets } = require('../read-budget/budgets.cjs')

const PICTURES_ONLY = { products_image_only: true, products_image_only_show_brand: true, products_image_only_show_category: true }
// The finishes of the walk (harness/exact-walk.cjs); the two left out are rules for its own books, not for what is in the shop.
const WIDE = ['torn', 'stockin', 'tax', 'points', 'sheet', 'cells', 'note', 'rows', 'again', 'long', 'dates', 'free', 'ownrow']
const ASKS_FIRST = { products: 'review', inventory: 'review', contacts: 'review' }
// Google comes back to these with a page that closes itself; it holds the time and nothing of the shop.
const OUTSIDE = new Set(['/api/auth/oauth/callback', '/api/system/drive-sync/oauth/callback'])
const REFUSES = ['governor', 'call_counting'] // these two count and refuse requests; they answer nothing themselves

const listed = async (world) => {
  const seen = new Map()
  for (const r of allRoutes(await routesOf(world))) if (r.method !== 'ALL' && r.method !== 'HEAD') seen.set(`${r.method} ${r.path}`, { method: r.method, route: r.path })
  return [...seen.values()]
}
/** The list of addresses, and the names of the parameters a request reads while it is answered. */
const PROBE = [
  LIST,
  [/return (getQueryParam\(this\.url, (key\d*)\));/, (whole, call, key) => `return globalThis.__sameAnswers.read(${call}, ${key});`],
  [/return (getQueryParams\(this\.url, (key\d*)\));/, (whole, call, key) => `return globalThis.__sameAnswers.read(${call}, ${key});`],
]
function probe() {
  const names = new Set()
  const read = (value, key) => {
    if (key !== undefined) { names.add(key); return value }
    return new Proxy(value ?? {}, { get(target, name) { if (typeof name === 'string') names.add(name); return target[name] }, has(target, name) { if (typeof name === 'string') names.add(name); return name in target } })
  }
  globalThis.__sameAnswers = { read }
  return { names }
}
/** The read switches that are on in the shop (28 December 2026). When one is turned on or off there, change it here. */
const LIVE = ['catalog_ranked_scope', 'ic_lot_counts', 'ic_simple', 'ic_wired', 'ledger_filter_sets', 'products_typed_order_js', 'report_atomic', 'report_atomic_long']
const switchNames = (checkout) => fs.readFileSync(path.join(checkout, 'src', 'lib', 'readSwitches.ts'), 'utf8').match(/KNOWN_READ_SWITCHES = \[([^\]]*)\]/)[1].match(/[a-z_0-9]+/g)

// ---------------------------------------------------------------- the large shop
async function largeShop(checkout, file) {
  const world = await createExactWorld({ checkout })
  world.raw.exec('PRAGMA foreign_keys = OFF')
  for (const sql of seedSql()) world.exec(sql)
  const staff = Object.entries(rightsOf(checkout)).map(([name, { permissions }], i) => [904 + i, name, permissions])
  for (const [id, name, permissions] of [[901, ADMIN.username, { all: true }], [903, 'budget_pictures', PICTURES_ONLY], ...staff]) {
    world.raw.prepare('INSERT INTO roles(id,name,code,permissions,is_system) VALUES(?,?,?,?,0)').run(id, `Role ${name}`, id === 901 ? 'admin' : id === 903 ? 'pictures' : `same_answers_${name}`, JSON.stringify(permissions))
    world.raw.prepare("INSERT INTO users(id,username,name,password,role_id,permissions,is_active,organization_id,must_change_password) VALUES(?,?,?,'x',?,'{}',1,(SELECT MIN(id) FROM organizations),0)").run(id, name, name, id)
    world.signIn(name, id)
  }
  world.raw.exec('PRAGMA foreign_keys = ON')
  const known = switchNames(checkout), post = async (url, body) => { const answer = await world.send('POST', url, body); if (answer.status >= 300) throw new Error(`${url}: ${answer.status} ${answer.text.slice(0, 200)}`); return answer.json }
  world.setSwitches(['ic_simple']); world.fresh()
  const ids = world.rows('SELECT id FROM products WHERE is_active=1 ORDER BY id LIMIT 40').map((row) => row.id)
  const lines = (list) => list.map((productId, i) => ({ productId, counted: i % 5 }))
  world.setSwitches([]); world.fresh()
  const check = await post('/api/inventory-checks/sessions', { branchId: 1, title: 'Same answers', productIds: ids.slice(0, 20), scope: {}, requestId: 'same-answers-1' })
  world.setSwitches(['ic_simple', 'ic_fix_stock']); world.fresh()
  const waiting = await world.send('POST', '/api/inventory-checks/submissions', { branchId: 1, requestId: 'same-answers-2', lines: lines(ids.slice(20)) })
  const sessions = (await world.send('GET', '/api/products/stock-in-sessions?page=1&pageSize=5')).json
  const first = (sessions.items || sessions.sessions || [])[0]
  // Every past day of the stored sales days, as the timed job keeps them.
  const daily = require('esbuild').buildSync({ entryPoints: [path.join(checkout, 'src', 'lib', 'salesDailyCron.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022', conditions: ['workerd', 'worker', 'browser'], nodePaths: [path.join(__dirname, '..', '..', 'node_modules')], logLevel: 'error' }).outputFiles[0].text
  const cron = { exports: {} }
  new Function('exports', 'require', 'module', daily)(cron.exports, require, cron)
  world.setSwitches(['sales_daily']); world.fresh()
  for (let round = 0, more = true; more && round < 4000; round += 1) { const result = await cron.exports.runSalesDailyRecompute(world.live().env); more = !result.skipped && Boolean(result.more || result.recovered) }
  world.setSwitches([])
  const fee = world.rows('SELECT fee_date, id FROM fees ORDER BY fee_date DESC, id DESC LIMIT 1 OFFSET 1999')[0], courier = 'delivery_actual_cost_usd IS NOT NULL OR delivery_actual_cost_khr IS NOT NULL'
  const sale = world.rows(`SELECT date(created_at, '+7 hours') AS d, datetime(created_at) AS dt, id FROM sales WHERE ${courier} ORDER BY d DESC, dt DESC, id DESC LIMIT 1 OFFSET 600`)[0]
  const top = world.row('SELECT (SELECT MAX(id) FROM fees) AS f, (SELECT MAX(id) FROM sales) AS s')
  const moved = world.row("SELECT id, substr(created_at,1,10) AS d, COALESCE(strftime('%Y-%m-%d %H:%M:%f',created_at),created_at) AS i FROM inventory_movements ORDER BY i DESC, id DESC LIMIT 1 OFFSET 9999")
  const token = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const fill = {
    checkId: check.item?.id, waitingId: waiting.json?.item?.id ?? check.item?.id, stockKey: encodeURIComponent(first?.key || first?.session_key || first?.id || 'none'),
    feeCursor: token({ v: 1, e: [fee.fee_date, fee.id], s: [sale.d, sale.dt, sale.id], h: [top.f, top.s] }), ledgerCursor: token({ v: 1, d: moved.d, i: moved.i, id: moved.id }),
  }
  const passes = loadBudgets().passes, on = (map) => Object.entries(map ?? {}).filter(([, state]) => state === 'on').map(([name]) => name)
  const questions = []
  const every = known.filter((name) => !REFUSES.includes(name))
  for (const [pass, base] of [['live', LIVE], ['free', on(passes.free.switches)], ['all', every]]) {
    for (const shape of getShapes(seedContext())) {
      const own = Boolean(shape.switches || shape.without)
      if (pass === 'all' ? own : false) continue
      const switches = [...new Set([...base, ...(shape.switches ?? [])])].filter((name) => !(shape.without ?? []).includes(name)).sort()
      const url = shape.url.replace(/\{\{(\w+)\}\}/g, (whole, name) => fill[name] ?? whole)
      const as = shape.anon ? null : shape.role ? 'budget_pictures' : ADMIN.username
      for (const who of [as, ...(pass === 'live' && as === ADMIN.username ? Object.keys(STAFF) : [])]) questions.push({ address: `${shape.label} [${pass}]`, url, switches, as: who })
    }
  }
  const database = world.save(file)
  world.dispose()
  return { database, questions }
}

// ---------------------------------------------------------------- the lived-in shop
const day = (back) => new Date(Date.now() + 7 * 3600e3 - back * 86400e3).toISOString().slice(0, 10)
const WINDOWS = [[day(0), day(0)], [day(1), day(0)], [day(29), day(0)], [day(400), day(0)], [day(60), day(20)], [day(1), day(1)]]
const STARTS = ['startDate', 'start_date', 'from', 'dateFrom', 'date_from', 'createdFrom', 'openedFrom', 'closedFrom'], ENDS = ['endDate', 'end_date', 'to', 'dateTo', 'date_to', 'createdTo', 'openedTo', 'closedTo']
const PAGES = ['page', 'closedPage', 'missingPage', 'mismatchPage'], SIZES = ['pageSize', 'page_size', 'limit', 'per_page']

function dictionary(world) {
  const column = (sql) => world.rows(sql).map((row) => String(Object.values(row)[0])), some = (list, n = 6) => list.filter((_, i) => i % Math.max(1, Math.floor(list.length / n)) === 0).slice(0, n)
  const products = column('SELECT id FROM products ORDER BY id'), names = column('SELECT DISTINCT name FROM products ORDER BY name'), receipts = column('SELECT receipt_number FROM sales ORDER BY id')
  const words = ['a', 'er', ...some(names, 4), ...names.slice(0, 2).map((name) => name.split(' ')[0].slice(0, 4)), ...some(column("SELECT barcode FROM products WHERE barcode<>''"), 2), ...some(receipts, 2), ...some(column('SELECT return_number FROM returns'), 1), ...some(column('SELECT name FROM customers'), 2), ...some(column('SELECT phone FROM customers'), 1), 'no such thing', "o'neil %_"]
  const people = column('SELECT id FROM users'), customers = column('SELECT id FROM customers'), suppliers = column('SELECT id FROM suppliers'), statuses = ['completed', 'awaiting_payment', 'cancelled', 'partial_return', 'returned', 'pending', 'approved', 'rejected', 'all', 'open', 'closed']
  const values = {
    search: words, q: words, query: words, name: some(names, 4), label: column('SELECT DISTINCT label FROM fees').slice(0, 4), brand: column("SELECT DISTINCT brand FROM products WHERE brand<>''"), category: column("SELECT DISTINCT category FROM products WHERE category<>''"), supplier: column('SELECT name FROM suppliers'),
    receipt: receipts, receipt_number: some(receipts, 4), phone: column('SELECT phone FROM customers'), status: statuses, sale_status: statuses, method: ['Cash', 'ABA'], payment_method: ['Cash', 'ABA'], paymentMethod: ['Cash', 'ABA'],
    period: ['day', 'week', 'month', 'year', day(0), day(0).slice(0, 7)], granularity: ['day', 'week', 'month', 'year'], mode: ['day', 'month', 'smart', 'all'], group: ['day', 'month', 'product', 'branch'], by: ['product', 'branch', 'cashier', 'customer', 'method', 'day', 'category', 'brand', 'supplier'],
    date: [day(0), day(1)], month: [day(0).slice(0, 7)], startTime: ['00:00', '12:00'], endTime: ['23:59', '12:00'], view: ['in', 'out', 'all', 'moved'], type: ['in', 'out', 'sale', 'return', 'transfer', 'brand', 'category', 'unit', 'other', 'delivery'], section: ['sales', 'products', 'inventory', 'returns', 'contacts'],
    sort: ['name_asc', 'name_desc', 'created_desc', 'created_asc', 'stock_desc', 'stock_asc', 'price_desc', 'price_asc', 'newest', 'oldest', 'amount_desc'], order: ['asc', 'desc'], direction: ['asc', 'desc'], sortBy: ['name', 'stock', 'date', 'total'], sortDirection: ['asc', 'desc'],
    stockState: ['low', 'out', 'in', 'all'], stock_state: ['low', 'out', 'in'], state: ['low', 'out', 'in', 'all', 'open'], stock: ['low', 'out', 'in'], include: ['branch_stock', 'branch_stock,images,batches,tagged_lots', 'branch_stock,images,batches,tagged_lots,lots', 'sales', 'family'],
    entity: ['sale', 'product', 'inventory', 'customer', 'return', 'fee'], insight: ['top_products', 'top_customers', 'top_cashiers', 'top_brands', 'top_categories'], scope: ['for_me', 'mine', 'all'], source: ['all', 'fees', 'sales'], kind: ['sale', 'return', 'transfer', 'product'], surface: ['pos', 'products'], value: column("SELECT DISTINCT brand FROM products WHERE brand<>''").slice(0, 2),
    part: ['returnState', 'stockSum'], after: ['0', '3', ...some(products, 2)], cursor: ['start'], branchIds: ['1', '2', '1,2'], ids: [products.slice(0, 3).join(','), products.join(',')], productIds: [products.slice(0, 3).join(',')], keys: ['exchange_rate'], reason: column('SELECT DISTINCT reason FROM returns').slice(0, 3), membership: column('SELECT membership_number FROM customers').slice(0, 2),
  }
  for (const [names, list] of [[['branchId', 'branch_id', 'branch', 'locationId'], ['1', '2', '1,2', 'all', '999']], [['productId', 'product_id', 'keepId'], some(products)], [['customerId', 'customer_id'], some(customers, 4)], [['supplierId', 'supplier_id'], some(suppliers, 3)], [['userId', 'user_id', 'cashierId', 'cashier_id', 'cashier'], people],
    [['entityId', 'saleId', 'sale_id'], some(column('SELECT id FROM sales'), 4)], [PAGES, ['1', '2', '3', '0', 'x']], [SIZES, ['1', '3', '7', '50', '1000']], [['offset'], ['0', '3']]]) for (const name of names) values[name] = list
  const flags = ['1', '0', 'true']
  return { of: (name) => values[name] ?? flags, records: {
    '/api/sales/': column('SELECT id FROM sales'), '/api/sales/discount-requests/': column('SELECT id FROM pending_actions'), '/api/returns/': column('SELECT id FROM returns'), '/api/products/': products, '/api/products/stock-ledger/': some(column('SELECT id FROM inventory_movements'), 60), '/api/products/auto-merges/': products,
    '/api/inventory/movements/': some(column('SELECT id FROM inventory_movements'), 60), '/api/action-history/movements/': some(column('SELECT id FROM inventory_movements'), 60), '/api/inventory/products/': products, '/api/action-history/': column('SELECT id FROM action_history'), '/api/customers/': customers, '/api/suppliers/': suppliers,
    '/api/delivery-contacts/': column('SELECT id FROM delivery_contacts'), '/api/users/': people, '/api/fees/': column('SELECT id FROM fees'), '/api/shifts/': column('SELECT id FROM shift_sessions'), '/api/branches/': ['1', '2'], '/api/review/': column('SELECT id FROM pending_actions'), '/api/import-jobs/': column('SELECT id FROM import_jobs'),
    '/api/inventory-checks/sessions/': column('SELECT id FROM inventory_check_sessions'), '/api/customers/membership/': column('SELECT membership_number FROM customers'), '/api/portal/membership/': column('SELECT membership_number FROM customers'), '/api/files/': column('SELECT id FROM file_assets') } }
}

const query = (pairs) => (pairs.length ? '?' + pairs.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('&') : '')
/** `name=value` for one parameter; the two ends of a period always come together. */
function choose(book, names, name, pick) {
  const at = STARTS.indexOf(name) >= 0 ? STARTS.indexOf(name) : ENDS.indexOf(name)
  if (at < 0) return [[name, pick(book.of(name))]]
  const [from, to] = pick(WINDOWS)
  return [...(names.includes(STARTS[at]) ? [[STARTS[at], from]] : []), ...(names.includes(ENDS[at]) ? [[ENDS[at], to]] : [])]
}

async function questionsOf(checkout, database, { mixes = 24, seed = 1 } = {}) {
  const seen = probe()
  const world = await createExactWorld({ checkout, database, sourceEdits: { bundle: PROBE } })
  const book = dictionary(world), next = random(seed), anyOf = (list) => list[Math.floor(next() * list.length)]
  const every = switchNames(checkout).filter((name) => !REFUSES.includes(name))
  const questions = [], left = []
  const routes = (await listed(world)).filter((r) => r.method === 'GET' && r.route.startsWith('/api/') && !OUTSIDE.has(r.route)).map((r) => r.route)
  world.setSwitches(every); world.fresh()
  for (const route of routes) {
    const known = book.records[route.slice(0, route.indexOf(':'))], records = !/:/.test(route) ? [null] : known?.length ? known : ['1']
    const urls = records.map((id) => route.replace(/:\w+\??/, id === null ? '' : encodeURIComponent(id)).replace(/:\w+\??/g, '1'))
    // The names a request reads show themselves while it is answered; a filter that is only read behind another one shows itself on the way.
    const names = new Set()
    const listen = async (url) => { seen.names.clear(); const answer = await world.send('GET', url); for (const name of seen.names) names.add(name); return answer }
    for (const url of urls.slice(0, 3)) await listen(url)
    const before = questions.length, ask = (url) => questions.push({ address: route, url })
    for (const url of urls) ask(url)
    for (const url of urls.slice(0, 2)) for (const name of [...names]) for (const [i, value] of (STARTS.includes(name) || ENDS.includes(name) ? WINDOWS : book.of(name)).entries()) {
      const pairs = choose(book, [...names], name, () => value)
      if (url === urls[0] && i < 2) await listen(url + query(pairs))
      ask(url + query(pairs))
    }
    const list = [...names]
    if (list.length > 1) for (let i = 0; i < mixes; i += 1) {
      const chosen = new Map()
      for (let k = 0; k < 2 + Math.floor(next() * 3); k += 1) for (const [name, value] of choose(book, list, anyOf(list), anyOf)) chosen.set(name, value)
      ask(anyOf(urls) + query([...chosen]))
    }
    if (questions.length === before) left.push(route)
  }
  world.dispose()
  const once = [...new Map(questions.map((q) => [q.url, q])).values()]
  return { routes, questions: once.flatMap((q, i) => [{ ...q, switches: LIVE, as: 'admin' }, { ...q, switches: every, as: 'admin' }, ...(i % 3 === 1 ? [{ ...q, switches: [], as: 'admin' }] : [])]).concat(
    once.flatMap((q, i) => [...Object.keys(STAFF), ...(i % 3 === 0 ? ['nobody'] : [])].map((as) => ({ ...q, switches: LIVE, as }))), once.filter((q) => q.address.startsWith('/api/portal')).map((q) => ({ ...q, switches: LIVE, as: null }))) }
}

/** What a walk does not do, once, over the real addresses: suppliers, couriers, expenses, notes, promotions, counts, a member's request, a file, somebody who asks first. */
async function furnish(shop) {
  const well = (answer, what) => { if (answer.status >= 300) throw new Error(`the shop cannot be furnished: ${what} ${answer.status} ${answer.text.slice(0, 200)}`); return answer }
  const post = async (url, body, options) => well(await shop.call('POST', url, body, options), url)
  for (const [i, name] of ['Supplier One', 'Supplier Two', 'សុខា ផ្គត់ផ្គង់'].entries()) await post('/api/suppliers', { name, phone: `01255510${i}`, client_request_id: shop.key('sup') })
  await post('/api/delivery-contacts', { name: 'Second Courier', phone: '012555200', area: 'North', client_request_id: shop.key('cou') })
  await post('/api/customers', { name: 'New Member', phone: '012555300', client_request_id: shop.key('cus') })
  for (const [label, money] of [['Rent', { amount_usd: 120.5 }], ['Ice', { amount_khr: 12500 }], ['Rent', { amount_usd: 3.35 }]]) well(await shop.expense({ label, ...money }), 'expense')
  await post('/api/notes', { title: 'A note', content: 'Words' })
  await post('/api/promotions/rules', { title: 'Ten off', rule_type: 'percent', percent_off: 10, scope_type: 'products', product_ids: [105], starts_at: day(1), ends_at: day(-20), is_active: true, client_request_id: shop.key('promo') })
  shop.world.setSwitches([]); shop.world.fresh()
  await post('/api/inventory-checks/sessions', { branchId: 1, title: 'A count', productIds: [101, 102, 104], scope: {}, requestId: shop.key('check') })
  shop.world.setSwitches(['ic_simple', 'ic_fix_stock', 'ic_wired', 'ic_lot_counts']); shop.world.fresh()
  for (const as of ['admin', 'clerk']) {
    const lines = [102, 104, 105].map((id, i) => {
      const lots = shop.lots(id, 1).map((lot) => ({ batchId: lot.batch, scope: 'lot', counted: lot.quantity + i, seen: lot.quantity })), sum = (name) => lots.reduce((n, lot) => n + lot[name], 0)
      return { productId: id, countedQuantity: sum('counted'), seenQuantity: sum('seen'), lots, ...(i ? { note: 'Counted twice' } : {}) }
    })
    await post('/api/inventory-checks/submissions', { branchId: 1, requestId: shop.key('counted'), lines }, { as })
  }
  const form = new FormData()
  form.append('file', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')], { type: 'image/png' }), 'plain.png')
  well(await shop.world.send('POST', '/api/files/upload', undefined, { form }), 'file')
  // Somebody whose changes wait for an approval.
  await post('/api/products', { name: 'Asked First', selling_price_usd: 4.5, client_request_id: shop.key('ask'), barcode: '8850009999' }, { as: 'asker' })
  well(await shop.sell({ items: [{ product: 104, quantity: 2, discount: { type: 'percent', value: 30 } }], payment: [], status: 'awaiting_payment' }), 'sale with a discount')
  shop.world.setSwitches([])
}

/** The shop's own manager and cashier, with the rights the source gives these two roles. */
const STAFF = { manager: 'manager', cashier: 'employee' }, ADMINS = ['admin', ADMIN.username]
function rightsOf(checkout) {
  const code = require('esbuild').buildSync({ entryPoints: [path.join(checkout, 'src', 'lib', 'roleDefaults.ts')], bundle: true, write: false, platform: 'node', format: 'cjs' }).outputFiles[0].text, made = { exports: {} }
  new Function('module', 'exports', code)(made, made.exports)
  return Object.fromEntries(Object.entries(STAFF).map(([name, role]) => [name, { role: `same_answers_${role}`, permissions: made.exports.DEFAULT_ROLE_PERMISSIONS[role] }]))
}

/** `seed` names the walk: its steps, the rate, tax, points and which finishes of the shop are on. */
async function livedShop(checkout, file, { seed = 1, length = 60, ...more } = {}) {
  const shop = await createExactShop({ checkout, accounts: { asker: { permissions: ASKS_FIRST }, ...rightsOf(checkout) } })
  const conditions = { ...makeConditions(seed), files: true, merges: true, points: true, wide: WIDE }
  let database = null
  const steps = makeWalk(seed, length, { files: true, merges: true, late: true })
  // The walk takes its shop back at the end, so the shop is saved after its last step.
  const failure = await runWalk(shop, steps, new Map(), { ...conditions, atEnd: async () => { await furnish(shop); database = shop.world.save(file) } })
  shop.world.dispose()
  if (!database) throw new Error(`the walk that builds the shop stopped: ${failure?.message}`)
  return { database, failure, ...(await questionsOf(checkout, database, more)) }
}

module.exports = { STAFF, ADMINS, furnish, ASKS_FIRST, largeShop, livedShop, LIST, listed, LIVE, matchRoute }
