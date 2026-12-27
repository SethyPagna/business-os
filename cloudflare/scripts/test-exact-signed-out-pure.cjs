'use strict'
// Every address the Worker answers, asked while signed out and by accounts without rights, on the whole Worker (harness/exact-world.cjs).
// The list of addresses is read from the running app (app.routes), never typed here. Synthetic data only.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createExactShop } = require('./harness/exact-shop.cjs')

const root = path.resolve(__dirname, '..')
const SAVING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

// ---------------------------------------------------------------- the app's own route table
// index.ts does not export the app, so one line of the bundle text hands its route table to the default export.
function appRoutesEdit() {
  const { buildSync } = require('esbuild')
  const text = buildSync({
    entryPoints: [path.join(root, 'src', 'index.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], external: ['node:*'], logLevel: 'error',
  }).outputFiles[0].text
  const found = text.match(/fetch: \(request, env, ctx\) => (app\d*)\.fetch\(/)
  assert.ok(found, 'the default export hands requests to the app')
  return [found[0], `routes: ${found[1]}.routes,\n  ${found[0]}`]
}

function savingRegistrationsInSource() {
  let count = 0
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(file)
      else if (file.endsWith('.ts')) count += (fs.readFileSync(file, 'utf8').match(/^\s*(?:app|route|router)\.(?:post|put|patch|delete)\(/gm) || []).length
    }
  }
  walk(path.join(root, 'src'))
  return count
}

// ---------------------------------------------------------------- marker values: none of these may appear in an answer to someone without the right
const MARK = {
  cost: '7777.31', costKhr: '31886971', stock: '987123', staffName: 'Zzmarker Staffname', staffUsername: 'zzmarkerstaff', staffEmail: 'zzmarker.staff@example.test',
  staffPhone: '012999870', passwordHash: 'zzmarker-password-hash', customerName: 'Zzmarker Customer', customerPhone: '012999871', customerEmail: 'zzmarker.customer@example.test',
  supplierName: 'Zzmarker Supplier', supplierPhone: '012999872', courierPhone: '012999873', driveToken: 'zzmarker-drive-token', providerKey: 'zzmarker-provider-key',
  providerEmail: 'zzmarker.provider@example.test', chatId: '-100999888777', botToken: '111222333:zzmarker-bot-token', cutoverToken: 'zzmarker-cutover-operator-token-000000000000',
  copyToken: 'zzmarker-copy-operator-token-000000000000000', encryptionKey: 'zzmarker-app-encryption-key-000000000000', backupBody: 'zzmarker-backup-body', screenshot: 'zzmarker-private-screenshot',
  noteText: 'zzmarker-private-note', abuseKey: 'zzmarker-portal-abuse-secret-0000000000000000',
}
const PRIVATE_SETTINGS = { drive_sync_refresh_token: MARK.driveToken, zz_provider_api_key: MARK.providerKey, telegram_chat_id: MARK.chatId }
const BINDINGS = { TELEGRAM_BOT_TOKEN: MARK.botToken, BRANCH_CUTOVER_OPERATOR_TOKEN: MARK.cutoverToken, DATABASE_COPY_OPERATOR_TOKEN: MARK.copyToken, APP_ENCRYPTION_KEY: MARK.encryptionKey, PORTAL_ABUSE_HMAC_SECRET: MARK.abuseKey,
  // The built frontend: one page for any document route, nothing else.
  STATIC_ASSETS: { fetch: async (request) => (new URL(request.url).pathname.startsWith('/assets/') ? new Response('missing', { status: 404 }) : new Response('<!doctype html><html></html>', { headers: { 'content-type': 'text/html' } })) },
}

function seedMarkers(shop) {
  const { world } = shop
  const run = (sql, ...values) => world.raw.prepare(sql).run(...values)
  world.stockWrite(() => {
    run(`INSERT INTO products(id,name,sku,barcode,category,brand,unit,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active,supplier) VALUES(901,'Marked Toner','SKU-901','8850000901','Skin','Plainbrand','pcs',?,9.5,38950,?,?,1,?)`,
      Number(MARK.stock), Number(MARK.cost), Number(MARK.costKhr), MARK.supplierName)
    run('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(901,1,?)', Number(MARK.stock))
  })
  run('INSERT INTO users(id,username,name,password,role_id,permissions,is_active,phone,email) VALUES(902,?,?,?,NULL,\'{}\',1,?,?)', MARK.staffUsername, MARK.staffName, MARK.passwordHash, MARK.staffPhone, MARK.staffEmail)
  run('INSERT INTO customers(id,name,phone,email,membership_number) VALUES(903,?,?,?,\'M9-0903\')', MARK.customerName, MARK.customerPhone, MARK.customerEmail)
  run('INSERT INTO suppliers(id,name,phone) VALUES(904,?,?)', MARK.supplierName, MARK.supplierPhone)
  run('INSERT INTO delivery_contacts(id,name,phone,area) VALUES(905,\'Plain Courier\',?,\'Plain area\')', MARK.courierPhone)
  run(`INSERT INTO ai_provider_configs(id,name,provider,account_email,api_key_encrypted) VALUES(906,'Plain provider','openai',?,?)`, MARK.providerEmail, MARK.providerKey)
  // Rows that belong to the administrator, so asking about them as someone else is a real question.
  run('INSERT INTO user_notes(id,user_id,title,content) VALUES(501,1,?,?)', 'Plain note', MARK.noteText)
  run('INSERT INTO action_history(id,scope,entity,entity_id,label,created_by_id) VALUES(601,\'products\',\'product\',\'901\',?,1)', MARK.noteText)
  run('INSERT INTO pending_actions(id,section,action_type,entity_type,entity_id,summary,requested_by,requested_by_name) VALUES(701,\'products\',\'update\',\'product\',901,?,1,?)', MARK.noteText, MARK.staffName)
  run('INSERT INTO import_jobs(id,type,created_by_id,created_by_name) VALUES(\'job-1\',\'products\',1,?)', MARK.staffName)
  // Every read switch of the Inventory Check on, so its routes exist and are reached.
  run('INSERT INTO system_flags(key,value) VALUES(\'read_switches\',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    JSON.stringify({ epoch: 1, switches: { ic_simple: 'on', ic_wired: 'on', ic_fix_stock: 'on', ic_lot_counts: 'on', ledger_keyset: 'on' } }))
  for (const [key, value] of Object.entries(PRIVATE_SETTINGS)) run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value)
}

const markersIn = (text) => Object.entries(MARK).filter(([, value]) => text.includes(value)).map(([name]) => name)

// ---------------------------------------------------------------- the database, table by table
function snapshot(world) {
  const tables = world.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((row) => row.name)
  const out = new Map()
  for (const table of tables) {
    const rows = world.raw.prepare(`SELECT * FROM "${table}"`).all()
    out.set(table, rows.map((row) => JSON.stringify(row, (k, v) => (typeof v === 'bigint' ? String(v) : v))).sort().join('\n'))
  }
  return out
}
const changedTables = (before, after) => [...after.keys()].filter((table) => before.get(table) !== after.get(table))

// ---------------------------------------------------------------- asking one address
const PARAMS = [
  [/^\/api\/products\//, '101'], [/^\/api\/sales\//, null], [/^\/api\/users\//, '902'], [/^\/api\/customers\//, '903'], [/^\/api\/suppliers\//, '904'],
  [/^\/api\/delivery-contacts\//, '905'], [/^\/api\/ai\//, '906'], [/^\/api\/portal\/membership\//, 'M9-0903'],
  [/^\/api\/import-jobs\//, 'job-1'], [/^\/api\/notes\//, '501'], [/^\/api\/action-history\//, '601'], [/^\/api\/review\//, '701'],
]
function fill(route, saleId) {
  const hit = PARAMS.find(([pattern]) => pattern.test(route))
  const value = hit ? (hit[1] ?? String(saleId)) : '1'
  return route.replace(':kind', 'add_items').replace(/:[A-Za-z_]+(\{[^}]*\})?\??/g, value).replace(/\*/g, 'zz-none')
}

const PLAUSIBLE = {
  id: 1, ids: [101], name: 'Plain name', title: 'Plain title', type: 'add', productId: 101, product_id: 101, branchId: 1, fromBranchId: 1, toBranchId: 2, quantity: 1, amount: 1, amount_usd: 1,
  items: [{ id: 1, product_id: 101, productId: 101, quantity: 1, branch_id: 1 }], password: 'Plain-password-123', currentPassword: 'Plain-password-123', newPassword: 'Plain-password-456',
  userId: 902, token: '000000', username: 'plainperson', email: 'someone@example.test', phone: '012555000', status: 'completed', client_request_id: 'plain-request-000001', reason: 'Plain reason', note: 'Plain note',
  confirm: 'DELETE', section: 'sales', key: 'business_name', value: 'Plain value', settings: { business_name: 'Plain value' }, exchange_rate: 4100, code: '000000', mode: 'off', field: 'status',
}

// Where the general body is turned away before the right is looked at, the body the screen would send.
const BODIES = {
  'POST /api/sales/bulk-update': (saleId) => ({ client_request_id: 'plain-request-000001', items: [{ id: saleId, expected_updated_at: null }], action: { kind: 'customer_name', name: 'Plain name' } }),
}

/** Runs one request inside a savepoint, reports the tables it changed and takes everything back. */
async function ask(world, base, { method, url, body, as, token, headers = {} }, ip) {
  const changesBefore = world.row('SELECT total_changes() AS n').n
  world.exec('SAVEPOINT one_address')
  try {
    const answer = await world.send(method, url, body, { as, token, headers: { 'cf-connecting-ip': `198.51.${Math.floor(ip / 250)}.${(ip % 250) + 1}`, origin: 'http://localhost', ...headers } })
    const changed = world.row('SELECT total_changes() AS n').n === changesBefore ? [] : changedTables(base, snapshot(world))
    return { ...answer, changed }
  } finally {
    world.exec('ROLLBACK TO one_address')
    world.exec('RELEASE one_address')
  }
}

// ---------------------------------------------------------------- named lists
// PUBLIC: what a visitor without a sign-in may get. status: every code it may answer. why: the reason in plain words.
const PAGE = '<!doctype html><html></html>'
// The app's own pages: the built frontend and nothing else (checked byte for byte), so the sign-in screen can load.
const DOCUMENTS = ('admin app login audit audit-log backup backups branches catalog contacts dashboard delivery-contacts fees files inventory library loyalty loyalty-points notes '
  + 'point-of-sale pos product products promos promotions receipt-settings receipts returns review review-queue sales server settings users').split(' ')
const PUBLIC = {}
const open = (address, status, why) => { PUBLIC[address] = { status, why } }
for (const address of ['/', '/index.html', ...DOCUMENTS.flatMap((name) => [`/${name}`, `/${name}/*`])]) open(`GET ${address}`, [200], 'app page without data')
open('GET /assets/*', [404], 'built files of the app; a missing one is a plain 404')
open('GET /robots.txt', [200], 'for search engines')
open('GET /sitemap.xml', [404], 'for search engines; the staff host has none')
open('GET /health', [200], 'is the server up: a fixed word and the time')
open('GET /ws', [426], 'live updates; without an upgrade there is nothing to say')
open('GET /uploads/*', [404], 'product and post pictures shown on the public shop')
open('POST /api/internal/branch-cutover/:action', [404], 'operator steps: hidden without the operator secret')
open('POST /api/internal/database-copy/:action', [404], 'operator steps: hidden without the operator secret')
const shopPage = 'the public shop: what a visitor sees anyway (no cost, supplier, stock figure or phone of a person)'
for (const name of ['config', 'bootstrap', 'catalog/meta', 'catalog/products', 'catalog/products/search', 'promotions']) open(`GET /api/portal/${name}`, [200], shopPage)
open('GET /api/portal/ai/status', [200], 'whether the shop assistant is on and its public wording')
open('POST /api/portal/ai/chat', [400, 401], 'shop assistant for visitors: refuses until the data-use notice is confirmed')
open('POST /api/portal/auth/signup', [400, 403], 'customer sign-up: paused unless the shop turns it on')
open('POST /api/portal/auth/signin', [400, 401], 'customer sign-in')
open('POST /api/portal/auth/signout', [200], 'customer sign-out: nothing to end')
open('GET /api/portal/auth/me', [200], 'who am I on the shop: nobody')
open('GET /api/portal/membership/:membershipNumber', [403], 'retired lookup: answers no to everyone')
open('POST /api/portal/submissions', [401, 403], 'customer screenshots: off unless the shop turns it on, and only for a signed-in customer')
open('POST /api/auth/login', [400, 401], 'staff sign-in')
open('POST /api/auth/logout', [200], 'staff sign-out: nothing to end')
open('POST /api/auth/device-status', [200], 'a device waiting for approval asks whether it may sign in: unknown is "expired"')
open('POST /api/auth/password-reset/email', [200, 400], 'forgot password: the same answer whether the account exists or not')
open('POST /api/auth/password-reset/admin-request', [200, 400], 'forgot password, ask the administrator: the same answer either way')
open('POST /api/auth/password-reset/complete', [400], 'finish a reset: needs the secret link')
open('POST /api/auth/password-reset/otp', [410], 'retired')
open('GET /api/auth/verification-capabilities', [200], 'which sign-in methods the sign-in screen offers; addresses and on/off only')
open('POST /api/auth/otp/verify', [400, 401], 'second step of sign-in')
open('POST /api/auth/oauth/start', [400], 'Google sign-in: not set up here')
open('GET /api/auth/oauth/callback', [400], 'Google returns here; without its values an error page')
open('POST /api/auth/oauth/complete', [400], 'retired step: says to use the callback')
open('GET /api/organizations/bootstrap', [200], 'the shop name for the sign-in screen')
open('GET /api/organizations/search', [200], 'find the shop by name on the sign-in screen')
open('GET /api/runtime/version', [200], 'build and plan tier, so the app knows when to reload')

// Tables a signed-out request may write, with the reason.
const SIGNED_OUT_WRITES = {
  rate_limit_events: 'counts attempts, so guessing is slowed down',
  login_lockouts: 'counts wrong staff passwords',
  portal_auth_lockouts: 'counts wrong customer passwords',
}
// Addresses that must never reach a private stored file, however the path is spelled.
const TRICKS = [
  '/uploads/%2e%2e%2fbackups%2fzz-backup.json', '/uploads/..%2Fprivate%2Fportal-submissions%2Fzz.png', '/uploads/%2e%2e/backups/zz-backup.json',
  '/uploads/private/portal-submissions/zz.png', '/uploads/backups/zz-backup.json', '/uploads/..%5Cbackups%5Czz-backup.json',
]

/** The live-update socket asked with an upgrade and no sign-in: it must be closed at once and never reach the hub. Node has no Workers socket pair, so one stands in. */
async function refusedSocket(world) {
  const closed = []
  const Real = globalThis.Response
  globalThis.WebSocketPair = function WebSocketPair() { return { 0: {}, 1: { accept() {}, close: (code, reason) => closed.push([code, reason]) } } }
  globalThis.Response = class extends Real {
    constructor(body, init) {
      super(body, init?.status === 101 ? { ...init, status: 200 } : init)
      if (init?.status === 101) Object.defineProperty(this, 'status', { value: 101 })
    }
  }
  const env = world.live().env
  const hub = env.BROADCAST_HUB
  let reached = 0
  env.BROADCAST_HUB = { ...hub, get: () => { reached += 1; return hub.get() } }
  try {
    await world.send('GET', '/ws', undefined, { as: null, headers: { Upgrade: 'websocket' } })
    await world.send('GET', '/ws', undefined, { as: 'admin', token: 'made-up-session-token', headers: { Upgrade: 'websocket' } })
  } finally {
    globalThis.Response = Real
    delete globalThis.WebSocketPair
    env.BROADCAST_HUB = hub
  }
  assert.deepEqual(closed, [[4001, 'invalid_session'], [4001, 'invalid_session']], 'the live socket closes a caller without a sign-in')
  assert.equal(reached, 0, 'the hub is not reached without a sign-in')
}
// ANY_SIGNED_IN: what an account with no rights at all may get besides 401 / 403.
const ANY_SIGNED_IN = {}
const ANY_SIGNED_IN_WRITES = {}
// What the look-only account can still change, and why.
const LOOK_ONLY_WRITES = {}

// ---------------------------------------------------------------- the look-only account
/** All pages, no action rights: the view tier where a section has one, otherwise the page switched on with every action of the permission catalog switched off. */
function lookOnlyPermissions() {
  const { buildSync } = require('esbuild')
  const code = buildSync({ entryPoints: [path.join(root, '..', 'frontend', 'src', 'utils', 'permissionActions.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'error' }).outputFiles[0].text
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require)
  const catalog = mod.exports.PERMISSION_ACTIONS
  assert.ok(Object.keys(catalog).length >= 8, 'the permission catalog was read')
  const permissions = { dashboard: true, sales: 'view', promotions: 'view', review: 'view', audit_log: 'view', settings: 'view', contacts_suppliers: true }
  for (const section of ['products', 'inventory', 'inventory_checks', 'branches', 'returns', 'fees', 'contacts']) permissions[section] = true
  for (const [section, actions] of Object.entries(catalog)) {
    for (const action of actions) if (!['view', 'history', 'view_courier_cost'].includes(action.key)) permissions[`${section}:${action.key}`] = false
  }
  return permissions
}

// ---------------------------------------------------------------- the passes
function listRoutes(world) {
  const all = world.live().worker.routes
  const handlers = all.filter((route) => route.method !== 'ALL')
  const unique = new Map()
  for (const route of handlers) if (route.method !== 'HEAD') unique.set(`${route.method} ${route.path}`, { method: route.method, path: route.path })
  return { all, handlers, routes: [...unique.values()] }
}

function problemsOfSignedOut(key, method, answer) {
  const found = []
  const entry = PUBLIC[key]
  if (entry) {
    if (!entry.status.includes(answer.status)) found.push(`${key}: public, but answered ${answer.status} (pinned ${entry.status.join('/')}): ${answer.text.slice(0, 200)}`)
  } else if (answer.status !== 401) found.push(`${key}: signed out answered ${answer.status}: ${answer.text.slice(0, 200)}`)
  const leaked = markersIn(answer.text)
  if (leaked.length) found.push(`${key}: the signed-out answer holds ${leaked.join(', ')}: ${answer.text.slice(0, 200)}`)
  const unexpected = answer.changed.filter((table) => !SIGNED_OUT_WRITES[table])
  if (unexpected.length) found.push(`${key}: changed ${unexpected.join(', ')} (answered ${answer.status})`)
  return found
}

async function signedOutPass(world, routes, saleId) {
  const failures = []
  const seen = new Map()
  let asked = 0
  const base = snapshot(world)
  for (const { method, path: route } of routes) {
    const key = `${method} ${route}`
    const url = fill(route, saleId)
    const bodies = SAVING.has(method) ? [{}, PLAUSIBLE] : [undefined]
    for (const body of bodies) {
      for (const cookie of [{ as: null }, { as: 'admin', token: 'made-up-session-token' }]) {
        const answer = await ask(world, base, { method, url, body, ...cookie }, asked++)
        failures.push(...problemsOfSignedOut(key, method, answer))
        if (key.startsWith('GET ') && PUBLIC[key]?.why === 'app page without data' && answer.text !== PAGE) failures.push(`${key}: the app page holds more than the built page: ${answer.text.slice(0, 200)}`)
        if (!seen.has(key)) seen.set(key, new Set())
        seen.get(key).add(answer.status)
      }
    }
  }
  for (const url of TRICKS) {
    const answer = await ask(world, base, { method: 'GET', url, as: null }, asked++)
    if (answer.status === 200 && answer.text !== PAGE) failures.push(`GET ${url}: answered 200: ${answer.text.slice(0, 200)}`)
    if (markersIn(answer.text).length) failures.push(`GET ${url}: the answer holds ${markersIn(answer.text).join(', ')}`)
  }
  await refusedSocket(world)
  const stale = Object.keys(PUBLIC).filter((key) => !seen.has(key))
  if (stale.length) failures.push(`listed as public but not an address: ${stale.join(', ')}`)
  return { failures: [...new Set(failures)], asked, seen, base }
}

async function signedInPass(world, routes, saleId, as, allowed, allowedWrites) {
  const failures = []
  const seen = new Map()
  let asked = 0
  const base = snapshot(world)
  for (const { method, path: route } of routes) {
    const key = `${method} ${route}`
    const url = fill(route, saleId)
    for (const body of SAVING.has(method) ? [{}, BODIES[key]?.(saleId) ?? PLAUSIBLE] : [undefined]) {
      const answer = await ask(world, base, { method, url, body, as }, 1000 + asked++)
      if (!seen.has(key)) seen.set(key, [])
      seen.get(key).push({ status: answer.status, text: answer.text.slice(0, 160), changed: answer.changed, leaked: markersIn(answer.text) })
      failures.push(...allowed(key, method, answer), ...allowedWrites(key, method, answer))
    }
  }
  return { failures: [...new Set(failures)], asked, seen }
}

const report = (title, failures) => assert.equal(failures.length, 0, `${title}:\n${failures.join('\n')}`)

async function main() {
  const started = Date.now()
  const edit = appRoutesEdit()
  const accounts = { lookonly: { permissions: lookOnlyPermissions() } }
  const shop = await createExactShop({ sourceEdits: { bundle: [edit] }, bindings: BINDINGS, accounts })
  const { world } = shop
  seedMarkers(shop)
  const sale = await shop.sell({ items: [{ product: 101, quantity: 1 }, { product: 102, quantity: 1 }], payment: [{ method: 'Cash', amount_usd: 17.25 }] })
  assert.ok(sale.status < 300, `a sale to ask about: ${sale.status} ${sale.text.slice(0, 200)}`)
  const saleId = world.row('SELECT max(id) AS id FROM sales').id
  await world.live().env.ASSETS.put('backups/zz-backup.json', MARK.backupBody)
  await world.live().env.ASSETS.put('private/portal-submissions/zz.png', MARK.screenshot)

  await world.run(async () => {
    const env = world.live().env
    await env.ASSETS.put('backups/zz-backup.json', MARK.backupBody)
    await env.ASSETS.put('private/portal-submissions/zz.png', MARK.screenshot)
    await world.send('GET', '/api/runtime/version', undefined, { as: null })

    const { all, handlers, routes } = listRoutes(world)
    const keys = new Set(routes.map((route) => `${route.method} ${route.path}`))
    for (const named of ['POST /api/sales', 'POST /api/returns/bulk', 'GET /api/users', 'POST /api/users', 'POST /api/backups', 'POST /api/settings', 'GET /health', 'GET /ws', 'GET /uploads/*', 'GET /robots.txt']) {
      assert.ok(keys.has(named), `the list of addresses holds ${named}`)
    }
    const savingRaw = handlers.filter((route) => SAVING.has(route.method)).length
    const savingSource = savingRegistrationsInSource()
    assert.ok(savingSource > 200 && savingRaw >= savingSource, `the app holds ${savingRaw} saving handlers, the source registers ${savingSource}`)
    console.log(`PASS list: ${routes.length} addresses (${routes.filter((r) => SAVING.has(r.method)).length} saving), ${all.length - handlers.length} middleware entries skipped; ${savingRaw} saving handlers against ${savingSource} registrations in the source`)
    if (process.env.EXACT_LIST) console.log(routes.map((r) => `${r.method} ${r.path}`).join('\n'))

    const out = await signedOutPass(world, routes, saleId)
    if (process.env.EXACT_DUMP) fs.writeFileSync(path.join(process.env.EXACT_DUMP, 'signed-out.json'), JSON.stringify({ failures: out.failures, seen: [...out.seen].map(([k, v]) => [k, [...v]]) }, null, 1))
    const nobody = await signedInPass(world, routes, saleId, 'nobody', () => [], () => [])
    const lookonly = await signedInPass(world, routes, saleId, 'lookonly', () => [], () => [])
    if (process.env.EXACT_DUMP) {
      for (const [name, pass] of [['nobody', nobody], ['lookonly', lookonly]]) fs.writeFileSync(path.join(process.env.EXACT_DUMP, `${name}.json`), JSON.stringify([...pass.seen], null, 1))
    }
    report('signed out', out.failures)
    console.log(`PASS signed out: ${out.asked} requests`)
    console.log(`seconds: ${(Date.now() - started) / 1000}`)
  })
  world.dispose()
}

main().catch((error) => { console.error(error.stack || error); process.exit(1) })
