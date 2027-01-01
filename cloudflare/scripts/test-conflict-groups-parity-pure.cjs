'use strict'
// Products -> Conflicts is grouped on the page (frontend/src/api/productConflictGroups.ts). On one large made-up shop the page's answer must be the one
// GET /api/products/possible-duplicates gives: the same groups in the same order with the same figures, for English and Khmer names and odd ones.
// The whole Worker and the page's real files run here; only the page's network call is replaced, by the Worker itself.
// Run: node scripts/test-conflict-groups-parity-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { loadAll } = require('./harness/load_migrations.cjs')
const { workerScript, d1, memoryKv, memoryR2, memoryCaches, durableObject } = require('./harness/inventory-check-whole-worker.cjs')

const PAGE = path.join(__dirname, '..', '..', 'frontend', 'src')
const lf = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')

// 1. One rule, written in two places: the same text, comments aside.
const grouping = (text) => {
  const from = text.indexOf('  const byBarcode = new Map'), end = '  return clusters.sort((a, b) => rank[a.severity] - rank[b.severity])\n', to = text.indexOf(end, from)
  assert.ok(from > 0 && to > from, 'the grouping is found')
  return text.slice(from, to + end.length).split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n')
}
assert.equal(grouping(lf(path.join(PAGE, 'utils/productConflictGroups.ts'))), grouping(lf(path.join(__dirname, '..', 'src/lib/productIdentity.ts'))), 'the page groups by the Worker\'s own rule')
console.log('PASS the page and the Worker hold the same grouping text')

// 2. The made-up shop: [name, barcode, active, header].
const BRANDS = ['Maybelline', 'L’Oréal Paris', 'Rom&nd', 'LANEIGE', '3CE', 'ក្រែម', 'Éclat', 'SK-II']
const KINDS = ['Fit Me Matte + Poreless Foundation 30ml', 'Hydra-Energetic Serum (30 ml)', 'Juicy Lasting Tint', 'Water Sleeping Mask 70ml', 'លាងមុខ 100ml', 'ម៉ាស់ សម្រាប់ ស្បែក']
function products() {
  const rows = []
  for (let i = 0; i < 6000; i += 1) {
    const name = `${BRANDS[i % 8]} ${KINDS[(i * 7) % 6]} ${i}`, words = name.split(' ')
    rows.push([name, `885${String(1e9 + i)}`, 1, 0])
    if (i % 40 === 1) rows.push([name.toUpperCase(), `885${String(2e9 + i)}`, 1, 0]) // A-Z folds in the database, É and Khmer do not
    if (i % 40 === 2) rows.push([words.reverse().join('-'), `885${String(3e9 + i)}`, 1, 0]) // word order and hyphens
    if (i % 40 === 3) rows.push([`${name} new`, `885${String(1e9 + i)}`, 1, 0]) // the same barcode
    if (i % 40 === 4) rows.push([name, `00885${String(1e9 + i)}`, 1, 0]) // leading zeros
    if (i % 40 === 5) rows.push([name.replace(' ', '  '), '', 1, 0]) // two blanks, no barcode
    if (i % 80 === 6) rows.push([name, null, 1, 0], [name, '0', 1, 0], [name, 'N/A', 1, 0])
    if (i % 80 === 7) rows.push([name, `885${String(1e9 + i)}`, 0, 0]) // not active
    if (i % 80 === 8) rows.push([name, `885${String(1e9 + i)}`, 1, 1]) // a group header
  }
  rows.push(['Shade 1', '0601', 1, 0], ['Shade 1', '601', 1, 0], ['Shade 2', '001', 1, 0], ['Shade 2', '1', 1, 0], ['Café Crème', '9900001', 1, 0], ['Cafe Creme', '9900002', 1, 0], ['CAFÉ CRÈME', '9900003', 1, 0],
    ['  Edge  blank  ', '9900004', 1, 0], ['Edge  blank', '9900005', 1, 0], ['Tab\tname', '9900006', 1, 0], ['tab name', '9900007', 1, 0], ['Code', ' 99000081 ', 1, 0], ['Other code', '99000081', 1, 0], ['Code', '9900-0081', 1, 0],
    ['១២៣ ក្រែម', '9900009', 1, 0], ['123 ក្រែម', '9900010', 1, 0], ['***', '9900011', 1, 0], ['---', '9900012', 1, 0], ['Ｆｕｌｌ width', '9900013', 1, 0], ['full width', '9900014', 1, 0], ['“Quoted” ‘name’ 😀', '9900015', 1, 0], ['Quoted name', '9900016', 1, 0],
    ['x'.repeat(300), '9900017', 1, 0], ['X'.repeat(300), '9900018', 1, 0], ['name', 'name', 1, 0], ['Name', 'NAME', 1, 0])
  return rows
}

async function boot() {
  const script = await workerScript(), raw = new DatabaseSync(':memory:')
  raw.exec('PRAGMA foreign_keys = OFF')
  for (const sql of loadAll()) raw.exec(sql)
  raw.limits.exprDepth = 100
  const env = { DB: d1(raw), CACHE: memoryKv(), ASSETS: memoryR2(), BROADCAST_HUB: durableObject(), SYNC_UPLOADS: durableObject(), PLAN_TIER: 'paid', BUSINESS_OS_PUBLIC_URL: 'https://shop.example.test', BUSINESS_OS_ADMIN_PASSWORD: 'Test-Admin-Pass-2026', BUSINESS_OS_ORGANIZATION_SLUG: 'testorg', EPOCH_SETTLE_MS: '0' }
  const sink = { log() {}, info() {}, debug() {}, warn() {}, error() {} }, mod = { exports: {} }
  script.runInThisContext()(mod.exports, require, mod, setTimeout, memoryCaches(), async () => { throw new TypeError('no network') }, sink)
  const asked = []
  const api = async (who, method, url, body) => {
    const waits = []
    asked.push(url)
    const response = await mod.exports.default.fetch(new Request(`https://admin.example.test${url}`, { method, headers: { accept: 'application/json', origin: 'https://admin.example.test', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...(who ? { cookie: `bos_session=${who}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }), env, { waitUntil: (work) => waits.push(work), passThroughOnException() {} })
    const text = await response.text()
    await Promise.all(waits)
    if (response.status >= 300) throw Object.assign(new Error(`${method} ${url}: ${response.status} ${text.slice(0, 200)}`), { status: response.status })
    return JSON.parse(text)
  }
  await api(null, 'GET', '/api/settings').catch(() => {}) // refused, but it makes the organization and the roles
  raw.exec("INSERT INTO system_flags(key,value) VALUES('stock_transaction_permit','legacy-separate-pool-v1')")
  const add = raw.prepare('INSERT INTO products(id,name,barcode,is_active,is_group,parent_id,selling_price_usd,cost_price_usd,cost_price_khr,image_path) VALUES(?,?,?,?,?,?,?,?,?,?)')
  const stock = raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,?)')
  raw.exec('BEGIN')
  products().forEach(([name, barcode, active, header], i) => {
    add.run(1000 + i, name, barcode, active, header, header ? 0 : null, 1 + (i % 50) / 4, i % 9 ? (i % 40) / 8 : null, i % 9 ? i % 40 * 500 : null, i % 5 ? null : `/uploads/p${i}.webp`)
    if (i % 3 && active && !header) stock.run(1000 + i, 1, i % 17)
  })
  raw.exec('COMMIT')
  raw.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
  const org = raw.prepare('SELECT id FROM organizations ORDER BY id LIMIT 1').get().id
  Object.entries({ admin: '{"all":true}', merger: '{"products":true,"products:merge_duplicates":true,"product_cost_view":false}', cashier: '{"pos":true}' }).forEach(([name, permissions], i) => {
    raw.prepare('INSERT INTO roles(id,name,code,permissions,is_system) VALUES(?,?,?,?,0)').run(901 + i, `Role ${name}`, name === 'admin' ? 'admin' : `role_${name}`, permissions)
    raw.prepare("INSERT INTO users(id,username,name,password,role_id,permissions,is_active,organization_id,must_change_password) VALUES(?,?,?,'x',?,'{}',1,?,0)").run(901 + i, name, name, 901 + i, org)
    raw.prepare("INSERT INTO user_sessions(user_id,token_hash,device_name,device_tz,expires_at,last_seen_at) VALUES(?,?,'Test','Asia/Phnom_Penh','2099-01-01T00:00:00.000Z',datetime('now'))").run(901 + i, createHash('sha256').update(name).digest('hex'))
  })
  return { raw, api, asked }
}

// The page's own files, with the network call answered by the Worker.
async function page(shop, who, edits = {}) {
  const used = new Set()
  const stubs = {
    './http.ts': 'export const apiFetch = (method, url) => globalThis.__conflictApi(method, url)',
    './actorReadScope.ts': 'export const captureActorReadScope = () => ({}); export const isActorReadScopeCurrent = () => true; export const subscribeCatalogueChange = () => () => {}',
    './queryCache.ts': 'export const readCachedQueryResult = async () => null; export const writeCachedQueryResult = async () => {}; export const clearCachedQueryResults = async () => {}',
    './websocket.ts': 'export const isWSConnected = () => true',
    react: 'export const useEffect = () => {}; export const useState = (value) => [value, () => {}]',
  }
  const built = await require('esbuild').build({
    entryPoints: [path.join(PAGE, 'api/productConflictGroups.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'error',
    plugins: [{ name: 'page', setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => (stubs[args.path] ? { path: args.path, namespace: 'stub' } : undefined))
      build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({ contents: stubs[args.path], loader: 'js' }))
      build.onLoad({ filter: /\.ts$/ }, (args) => {
        let contents = lf(args.path)
        for (const [from, to] of edits[path.basename(args.path)] ?? []) if (contents.includes(from)) { contents = contents.replace(from, () => to); used.add(from) }
        return { contents, loader: 'ts' }
      })
    } }],
  })
  for (const [from] of Object.values(edits).flat()) assert.ok(used.has(from), `the anchor is in no file: ${from}`)
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', built.outputFiles[0].text)(mod, mod.exports, require)
  return async () => { globalThis.__conflictApi = (method, url) => shop.api(who, method, url); return mod.exports.readConflictGroups() }
}

// What is compared: type, value, class, and every figure of every member, in order (the order of the fields inside a product says nothing).
const shown = (answer) => answer.clusters.map((group) => [group.type, group.value, group.severity, group.products.map((p) => Object.fromEntries(Object.entries(p).sort(([a], [b]) => (a < b ? -1 : 1))))])

async function compare(shop, who, read) {
  const own = await read(), server = await shop.api(who, 'GET', '/api/products/possible-duplicates')
  assert.ok(own, 'the page could answer itself')
  assert.equal(own.clusters.length, server.clusters.length, `${who}: as many groups`)
  assert.deepEqual(shown(own), shown(server), `${who}: the same groups, order and figures`)
  return server.clusters
}

;(async () => {
  const shop = await boot()
  const admin = await page(shop, 'admin'), merger = await page(shop, 'merger')
  let groups = await compare(shop, 'admin', admin)
  const count = (severity) => groups.filter((group) => group.severity === severity).length
  const classes = ['leading_zero', 'same_barcode', 'same_name', 'similar_name'].map(count)
  assert.ok(classes.every((n) => n > 50), `every class is there: ${classes}`)
  assert.ok(groups.some((group) => /[ក-៿]/.test(group.products[0].name)) && groups.some((group) => group.products.length > 2), 'Khmer names and larger groups too')
  const members = new Set(groups.flatMap((group) => group.products.map((p) => p.id)))
  for (const row of shop.raw.prepare('SELECT id FROM products WHERE is_active = 0 OR is_group = 1').all()) assert.ok(!members.has(row.id), 'no hidden product and no header')
  console.log(`PASS ${groups.length} groups (${classes.join(', ')}) of ${members.size} products: the page's answer is the Worker's, for an administrator`)
  await compare(shop, 'merger', merger)
  assert.ok(!('cost_price_usd' in (await merger()).clusters[0].products[0]), 'no cost for an account that may not see it')
  console.log('PASS the same for an account that may merge but sees no cost')
  const heavy = shop.asked.length
  await admin()
  assert.ok(shop.asked.slice(heavy).every((url) => /search-index|rulings=1|members=/.test(url)), 'the page never asks the Worker to compare the products')

  // Every kind of "keep separate" ruling, given for a group of each class and for one in Khmer.
  for (const severity of ['leading_zero', 'same_barcode', 'same_name', 'similar_name']) {
    const picks = groups.filter((group) => group.severity === severity)
    for (const group of [picks[0], picks.find((g) => /[ក-៿]/.test(g.value)) ?? picks[1]]) await shop.api('admin', 'POST', '/api/products/possible-duplicates/dismiss', { type: group.type, value: group.value })
  }
  const before = groups.length
  groups = await compare(shop, 'admin', admin)
  assert.ok(groups.length <= before - 7, `the rulings count: ${before} -> ${groups.length}`)
  console.log('PASS the same after eight "keep separate" rulings')

  // A product that changes without an announcement: the page sees that its names are old and leaves the answer to the Worker.
  const victim = groups.find((group) => group.severity === 'same_name').products[0].id
  shop.raw.prepare("UPDATE products SET name = 'Renamed elsewhere' WHERE id = ?").run(victim)
  assert.equal(await admin(), null, 'old names are noticed')
  await shop.api('admin', 'POST', '/api/products/possible-duplicates/dismiss', { type: 'name', value: 'nothing of this name' }) // announces "products"
  await compare(shop, 'admin', admin)
  console.log('PASS a change is noticed, and announced it is in the page\'s answer')
  assert.equal(await (await page(shop, 'cashier'))().catch((error) => error.status), 403, 'an account that may not merge gets nothing')

  const faults = {
    'group headers are compared': { 'productSearchIndex.ts': [['.filter(([id]) => !headers.has(id))', '']] },
    'capitals outside A-Z fold as well': { 'productConflictGroups.ts': [['name_key: serverNameKey(row.name)', 'name_key: row.name.trim().toLowerCase()']] },
    'short barcodes count': { 'productConflictGroups.ts': [['const MIN_REAL_BARCODE_LENGTH = 4', 'const MIN_REAL_BARCODE_LENGTH = 1']] },
    'rulings are not read': { 'productConflictGroups.ts': [['})), rulings)', '})), [])']] },
    'figures of the first portion only': { 'productConflictGroups.ts': [['Promise.all(portions.map(', 'Promise.all(portions.slice(0, 1).map(']] },
    'old names are not noticed': { 'productConflictGroups.ts': [["String(row.name ?? '') === member.name", 'true']] },
    'order by name, not by id': { 'productSearchIndex.ts': [['.sort((a, b) => a.id - b.id)', '.sort((a, b) => (a.name < b.name ? -1 : 1))']] },
  }
  const wrong = []
  for (const [name, edits] of Object.entries(faults)) {
    const read = await page(shop, 'admin', edits) // two files are called productConflictGroups.ts: the one that holds the text is changed
    if (name === 'old names are not noticed') shop.raw.prepare("UPDATE products SET name = 'Renamed again' WHERE id = ?").run(victim + 1)
    try { await compare(shop, 'admin', read); wrong.push(name) } catch (error) { if (!(error instanceof assert.AssertionError)) throw error; console.log(`PASS found: ${name}`) }
  }
  assert.deepEqual(wrong, [], 'every planted fault is found')
})().catch((error) => { console.error(error); process.exit(1) })
