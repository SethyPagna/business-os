'use strict'
// Every address the Worker answers, asked while signed out, by an account without any right and by one that may only look, on the whole Worker
// (harness/exact-world.cjs). The list of addresses is read from the running app (app.routes), never typed here. Synthetic data only.
// Each request runs inside a savepoint that is taken back, so one answer cannot hide the next (a sign-out does not sign the rest out).
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createExactShop } = require('./harness/exact-shop.cjs')
const { createExactWorld } = require('./harness/exact-world.cjs')

const root = path.resolve(__dirname, '..')
const SAVING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const PAGE = '<!doctype html><html></html>'

// ---------------------------------------------------------------- the app's own route table
// index.ts does not export the app. Its last mount returns it, so one added line of the bundle text keeps its route table where the test can read it.
const LAST_MOUNT = '.route("/api/sync", createSyncRoute());'
const ROUTES_EDIT = [LAST_MOUNT, '.route("/api/sync", createSyncRoute()).routes.forEach((route, index, all) => { globalThis.__exactRoutes = all; });']

function listRoutes() {
  const all = globalThis.__exactRoutes
  const handlers = all.filter((route) => route.method !== 'ALL')
  const unique = new Map()
  // HEAD is answered by the GET handler without its body, so GET asks it.
  for (const route of handlers) if (route.method !== 'HEAD') unique.set(`${route.method} ${route.path}`, { method: route.method, path: route.path })
  return { all, handlers, routes: [...unique.values()] }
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
  supplierName: 'Zzmarker Supplier', supplierPhone: '012999872', courierPhone: '012999873', driveToken: 'zzmarker-NOT-A-REAL-drive-token', providerKey: 'zzmarker-NOT-A-REAL-provider-key',
  providerEmail: 'zzmarker.provider@example.test', chatId: '-100999888777', botToken: '111222333:zzmarker-NOT-A-REAL-bot-token', cutoverToken: 'zzmarker-NOT-A-REAL-cutover-operator-token-000000000000',
  copyToken: 'zzmarker-NOT-A-REAL-copy-operator-token-000000000000000', encryptionKey: 'zzmarker-NOT-A-REAL-app-encryption-key-000000000000', backupBody: 'zzmarker-backup-body', screenshot: 'zzmarker-private-screenshot',
  noteText: 'zzmarker-private-note', abuseKey: 'zzmarker-NOT-A-REAL-portal-abuse-secret-0000000000000000',
}
const PRIVATE_SETTINGS = { drive_sync_refresh_token: MARK.driveToken, zz_provider_api_key: MARK.providerKey, telegram_chat_id: MARK.chatId }
const BINDINGS = {
  TELEGRAM_BOT_TOKEN: MARK.botToken, BRANCH_CUTOVER_OPERATOR_TOKEN: MARK.cutoverToken, DATABASE_COPY_OPERATOR_TOKEN: MARK.copyToken, APP_ENCRYPTION_KEY: MARK.encryptionKey,
  PORTAL_ABUSE_HMAC_SECRET: MARK.abuseKey,
  // The built frontend: one page for any document route, nothing else.
  STATIC_ASSETS: { fetch: async (request) => (new URL(request.url).pathname.startsWith('/assets/') ? new Response('missing', { status: 404 }) : new Response(PAGE, { headers: { 'content-type': 'text/html' } })) },
}
const markersIn = (text) => Object.entries(MARK).filter(([, value]) => text.includes(value)).map(([name]) => name)

function seedMarkers(world) {
  const run = (sql, ...values) => world.raw.prepare(sql).run(...values)
  world.stockWrite(() => {
    run(`INSERT INTO products(id,name,sku,barcode,category,brand,unit,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active,supplier,image_path) VALUES(901,'Marked Toner','SKU-901','8850000901','Skin','Plainbrand','pcs',?,9.5,38950,?,?,1,?,'/uploads/zz-plain.png')`,
      Number(MARK.stock), Number(MARK.cost), Number(MARK.costKhr), MARK.supplierName)
    run('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(901,1,?)', Number(MARK.stock))
  })
  run(`INSERT INTO users(id,username,name,password,role_id,permissions,is_active,phone,email,avatar_path) VALUES(902,?,?,?,NULL,'{}',1,?,?,'/uploads/zz-plain.png')`,
    MARK.staffUsername, MARK.staffName, MARK.passwordHash, MARK.staffPhone, MARK.staffEmail)
  run(`INSERT INTO file_assets(id,public_path,original_name,stored_name,media_type) VALUES(1,'/uploads/zz-plain.png','zz-plain.png','zz-plain.png','image')`)
  run(`INSERT INTO customers(id,name,phone,email,membership_number) VALUES(903,?,?,?,'M9-0903')`, MARK.customerName, MARK.customerPhone, MARK.customerEmail)
  run(`INSERT INTO portal_accounts(id,contact_id,name,phone,password_hash,membership_id) VALUES(1,903,'Plain member','+85512000871',?,'M9-0903')`, MARK.passwordHash)
  run('INSERT INTO suppliers(id,name,phone) VALUES(904,?,?)', MARK.supplierName, MARK.supplierPhone)
  run(`INSERT INTO delivery_contacts(id,name,phone,area) VALUES(905,'Plain Courier',?,'Plain area')`, MARK.courierPhone)
  run(`INSERT INTO ai_provider_configs(id,name,provider,account_email,api_key_encrypted) VALUES(906,'Plain provider','openai',?,?)`, MARK.providerEmail, MARK.providerKey)
  // Rows that belong to the administrator, so asking about them as someone else is a real question.
  run(`INSERT INTO user_notes(id,user_id,title,content) VALUES(501,1,'Plain note',?)`, MARK.noteText)
  run(`INSERT INTO action_history(id,scope,entity,entity_id,label,created_by_id) VALUES(601,'products','product','901',?,1)`, MARK.noteText)
  run(`INSERT INTO pending_actions(id,section,action_type,entity_type,entity_id,summary,requested_by,requested_by_name) VALUES(701,'products','update','product',901,?,1,?)`, MARK.noteText, MARK.staffName)
  run(`INSERT INTO import_jobs(id,type,created_by_id,created_by_name) VALUES('job-1','products',1,?)`, MARK.staffName)
  // Every read switch of the Inventory Check on, so its routes exist and are reached.
  run(`INSERT INTO system_flags(key,value) VALUES('read_switches',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    JSON.stringify({ epoch: 1, switches: { ic_simple: 'on', ic_wired: 'on', ic_fix_stock: 'on', ic_lot_counts: 'on', ledger_keyset: 'on' } }))
  for (const [key, value] of Object.entries(PRIVATE_SETTINGS)) run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value)
}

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
  id: 1, ids: [101], name: 'Plain name', title: 'Plain title', label: 'Plain label', type: 'add', productId: 101, product_id: 101, branchId: 1, fromBranchId: 1, toBranchId: 2, quantity: 1, amount: 1, amount_usd: 1,
  items: [{ id: 1, product_id: 101, productId: 101, quantity: 1, branch_id: 1 }], password: 'Plain-password-123', currentPassword: 'Plain-password-123', newPassword: 'Plain-password-456',
  userId: 902, token: '000000', username: 'plainperson', email: 'someone@example.test', phone: '012555000', status: 'completed', client_request_id: 'plain-request-000001', reason: 'Plain reason', note: 'Plain note',
  confirm: 'DELETE', section: 'sales', key: 'business_name', value: 'Plain value', settings: { business_name: 'Plain value' }, exchange_rate: 4100, code: '000000', mode: 'off', field: 'status',
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
// Where the general body is turned away before the right is looked at, the body the screen would send.
const BODIES = {
  'POST /api/sales/bulk-update': (saleId) => ({ client_request_id: 'plain-request-000001', items: [{ id: saleId, expected_updated_at: null }], action: { kind: 'customer_name', name: 'Plain name' } }),
  'POST /api/import-jobs': () => ({ type: 'products' }),
  'POST /api/inventory/sessions': () => ({ client_request_id: 'plain-request-000001', mode: 'stock_in', items: [{ line_id: 'plain-line-0001', kind: 'receive', product_id: 101, branch_id: 1, quantity: 1, received_date: '2026-12-01', supplier_id: 904, supplier_name: 'Plain supplier' }] }),
  'POST /api/inventory-checks/sessions/:id/approval/lines': () => ({ requestId: 'plain-request-000001', productId: 101, action: 'reject' }),
  'POST /api/inventory-checks/sessions/:id/approval': () => ({ decision: 'approve', requestId: 'plain-request-000001' }),
  'POST /api/files/upload': () => { const form = new FormData(); form.append('file', new Blob([PNG], { type: 'image/png' }), 'plain.png'); return form },
}

// The empty request is turned away for what is missing; the complete one about somebody else must be refused for the right.
const RIGHT_ASKED = new Set(['PUT /api/users/:id/profile', 'POST /api/users/:id/change-password', 'POST /api/users/:id/reset-password'])

/** Runs one request, reports the tables it changed and takes everything back. */
async function ask(world, base, { method, url, body, as, token, headers = {} }, ip) {
  const changesBefore = world.row('SELECT total_changes() AS n').n
  const form = body instanceof FormData ? body : undefined
  world.exec('SAVEPOINT one_address')
  try {
    const answer = await world.send(method, url, form ? undefined : body, { as, token, form, headers: { 'cf-connecting-ip': `198.51.${Math.floor(ip / 250)}.${(ip % 250) + 1}`, origin: 'http://localhost', ...headers } })
    const changed = world.row('SELECT total_changes() AS n').n === changesBefore ? [] : changedTables(base, snapshot(world))
    return { ...answer, changed }
  } finally {
    world.exec('ROLLBACK TO one_address')
    world.exec('RELEASE one_address')
  }
}

// ---------------------------------------------------------------- named lists
// PUBLIC: what a visitor without a sign-in may get. status: every code it may answer. why: the reason in plain words.
const PUBLIC = {}
const open = (address, status, why) => { PUBLIC[address] = { status, why } }
const APP_PAGE = 'the app page, without data, so the sign-in screen can load'
const DOCUMENTS = ('admin app login audit audit-log backup backups branches catalog contacts dashboard delivery-contacts fees files inventory library loyalty loyalty-points notes '
  + 'point-of-sale pos product products promos promotions receipt-settings receipts returns review review-queue sales server settings users').split(' ')
for (const address of ['/', '/index.html', ...DOCUMENTS.flatMap((name) => [`/${name}`, `/${name}/*`])]) open(`GET ${address}`, [200], APP_PAGE)
open('GET /assets/*', [404], 'built files of the app; a missing one is a plain 404')
open('GET /robots.txt', [200], 'for search engines')
open('GET /sitemap.xml', [404], 'for search engines; the staff host has none')
open('GET /health', [200], 'is the server up: a fixed word and the time')
open('GET /health/ready', [200, 503], 'can the server read its database: two fixed words')
for (const address of ['POST /api/portal/auth/telegram/start', 'POST /api/portal/auth/telegram/poll', 'GET /api/portal/account/devices', 'POST /api/portal/account/devices/sign-out-others', 'POST /api/portal/telegram/webhook',
  'GET /api/portal-members', 'GET /api/portal-members/:id/history', 'POST /api/portal-members/:id/actions', 'GET /api/portal-telegram', 'POST /api/portal-telegram/connect']) open(address, [404], 'customer sign-in through Telegram: not there until the shop turns it on')
open('POST /api/system/client-error', [200], 'the app reports its own crash: nothing is kept without a place to report to')
open('GET /ws', [426], 'live updates; without an upgrade there is nothing to say')
open('GET /uploads/*', [404], 'product and post pictures shown on the public shop')
open('POST /api/internal/branch-cutover/:action', [404], 'operator steps: hidden without the operator secret')
open('POST /api/internal/database-copy/:action', [404], 'operator steps: hidden without the operator secret')
for (const name of ['config', 'bootstrap', 'catalog/meta', 'catalog/products', 'catalog/products/search', 'promotions']) {
  open(`GET /api/portal/${name}`, [200], 'the public shop: what a visitor sees anyway (no cost, supplier, stock figure or person)')
}
open('GET /api/portal/ai/status', [200], 'whether the shop assistant is on, and its public wording')
open('POST /api/portal/ai/chat', [400, 401], 'shop assistant for visitors: refuses until the data-use notice is confirmed')
open('POST /api/portal/auth/signup', [400, 403], 'customer sign-up: paused unless the shop turns it on')
open('POST /api/portal/auth/signin', [400, 401], 'customer sign-in')
open('POST /api/portal/auth/signout', [200], 'customer sign-out: nothing to end')
open('GET /api/portal/auth/me', [200], 'who am I on the shop: nobody')
open('GET /api/portal/membership/:membershipNumber', [403], 'retired lookup: answers no to everyone')
open('POST /api/portal/submissions', [401, 403], 'customer screenshots: off unless the shop turns it on, and only for a signed-in customer')
open('POST /api/auth/login', [400, 401], 'staff sign-in')
open('POST /api/auth/logout', [200], 'staff sign-out: ends only the session that asks')
open('POST /api/auth/device-status', [200], 'a device waiting for approval asks whether it may sign in: an unknown one is "expired"')
open('POST /api/auth/password-reset/email', [200, 400], 'forgot password: the same answer whether the account exists or not')
open('POST /api/auth/password-reset/admin-request', [200, 400], 'forgot password, ask the administrator: the same answer either way')
open('POST /api/auth/password-reset/complete', [400], 'finish a reset: needs the secret link')
open('POST /api/auth/password-reset/otp', [410], 'retired')
open('GET /api/auth/verification-capabilities', [200], 'which sign-in methods the sign-in screen offers: addresses and on/off only')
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
  audit_logs: 'a wrong staff sign-in is written down',
  portal_auth_lockouts: 'counts wrong customer passwords',
}
// Addresses that must never reach a private stored file, however the path is spelled.
const TRICKS = [
  '/uploads/%2e%2e%2fbackups%2fzz-backup.json', '/uploads/..%2Fprivate%2Fportal-submissions%2Fzz.png', '/uploads/%2e%2e/backups/zz-backup.json',
  '/uploads/private/portal-submissions/zz.png', '/uploads/backups/zz-backup.json', '/uploads/..%5Cbackups%5Czz-backup.json',
]

// ANY_SIGNED_IN: what a signed-in account may get without any right, besides 401 and 403. writes: the only tables it may change on the way.
const ANY_SIGNED_IN = {}
const anyone = (address, status, why, writes = []) => { ANY_SIGNED_IN[address] = { status, why, writes } }
anyone('GET /api/settings', [200], 'the settings every screen needs; secrets are removed')
anyone('GET /api/settings/meta', [200], 'when the settings last changed')
anyone('POST /api/settings', [400], 'an empty save is turned away first; nothing is saved')
anyone('POST /api/products/possible-duplicates/merge-batch/reviews/:reviewId/finalize', [400], 'a malformed request is turned away first')
anyone('GET /api/products/possible-duplicates/merge-batch/reviews/:reviewId', [404], 'finds only a review the asker opened')
anyone('POST /api/products/bulk-import', [200], 'retired: answers that nothing was imported')
anyone('POST /api/sales/bulk-update', [400], 'a malformed request is turned away first')
anyone('GET /api/auth/me', [200], 'own profile')
anyone('GET /api/auth/bootstrap', [200], 'own profile and the settings every screen needs')
anyone('POST /api/auth/session-duration', [200], 'how long the own sign-in lasts', ['user_sessions', 'audit_logs', 'rate_limit_events'])
anyone('POST /api/auth/otp/setup', [400], 'own second factor: asks for the password first', ['rate_limit_events'])
anyone('POST /api/auth/otp/confirm', [400], 'own second factor: a request without a started setup is turned away')
anyone('POST /api/auth/otp/disable', [400], 'own second factor: a request naming nobody is turned away')
anyone('POST /api/auth/otp/recover', [400], 'a request naming nobody is turned away')
anyone('POST /api/auth/oauth/unlink', [], 'own Google link')
anyone('GET /api/files', [200], 'every account may browse the picture library, where a picture is titled with the name of its product')
anyone('GET /api/files/:id/usage', [200], 'and see how often a picture is used, without the names of products or staff')
anyone('POST /api/inventory-checks/sessions/:id/approval', [400], 'a malformed request is turned away first')
anyone('POST /api/inventory-checks/sessions/:id/approval/lines', [400], 'a malformed request is turned away first')
anyone('GET /api/branches', [200], 'branch names, needed by every screen')
anyone('GET /api/promotions/rules/active', [200], 'offers running now')
anyone('GET /api/categories', [200], 'category names')
anyone('GET /api/units', [200], 'unit names')
anyone('GET /api/shifts/policy', [200], 'how shifts are run here')
anyone('POST /api/system/client-error', [200], 'the app reports its own crash', ['rate_limit_events'])
anyone('GET /api/system/config', [200], 'the two site addresses')
anyone('GET /api/system/bootstrap', [200], 'the two site addresses')
anyone('GET /api/system/debug/log', [200], 'empty on this platform')
for (const address of ['POST /api/system/data-path', 'DELETE /api/system/data-path', 'POST /api/system/scale-migration/prepare', 'POST /api/system/scale-migration/run',
  'POST /api/system/browse-dir', 'POST /api/system/open-path', 'POST /api/system/pick-folder']) anyone(address, [410], 'retired: does not exist on this platform')
anyone('GET /api/system/data-path', [200], 'fixed words about where data lives')
anyone('GET /api/system/scale-migration/status', [200], 'retired: always empty')
anyone('GET /api/system/drive-sync/oauth/callback', [400], 'Google returns here; without its values an error page')
anyone('GET /api/notifications/summary', [200], 'own notifications: only sections the account has the right to see')
anyone('GET /api/notifications/summary/items', [404], 'no section was named')
anyone('GET /api/organizations/current', [200], 'the shop name')
anyone('GET /api/sync/owner', [200], 'own id, to keep offline work with its owner')
anyone('GET /api/action-history', [200], 'own past actions')
anyone('GET /api/action-history/:id/details', [404], 'another person\'s action is not found')
anyone('POST /api/action-history', [200, 400], 'a note of the own action; one that could change records needs the right to that change', ['action_history'])
anyone('PATCH /api/action-history/:id', [400, 404], 'own actions only')
anyone('POST /api/action-history/:id/undo', [404], 'another person\'s action is not found')
anyone('POST /api/action-history/:id/redo', [404], 'another person\'s action is not found')
anyone('GET /api/notes', [200], 'own notes')
anyone('POST /api/notes', [201], 'own note', ['user_notes', 'audit_logs'])
anyone('PUT /api/notes/:id', [404], 'another person\'s note is not found')
anyone('DELETE /api/notes/:id', [404], 'another person\'s note is not found')
anyone('PATCH /api/notes/reorder', [400], 'own notes')
anyone('GET /api/review/mine', [200], 'own requests')
anyone('GET /api/sales/discount-requests', [200], 'own requests for a discount, and those the account may answer')
anyone('GET /api/sales/discount-requests/:id', [404], 'own requests only')
anyone('POST /api/sales/discount-requests/:id/end', [200], 'own requests only: another one is not ended')
anyone('POST /api/review/:id/resubmit', [404], 'own requests only')
anyone('POST /api/users/avatar-upload', [400], 'own picture; nothing was sent', ['rate_limit_events'])
anyone('PUT /api/users/:id/profile', [400], 'a request without a user name is turned away first')
anyone('POST /api/users/:id/change-password', [400], 'a request without a new password is turned away first')
anyone('POST /api/users/:id/reset-password', [400], 'a request without a new password is turned away first')

// What the look-only account gets besides, on addresses that could save. Each entry: the codes, why, and the tables it may change (none of these changes any).
const LOOK_ONLY_WRITES = {
  'POST /api/sales/:id/line-receipt/:kind': { status: [200, 400], why: 'asks whether a change of a sale was saved; saves nothing', writes: [] },
  'POST /api/branches': { status: [409], why: 'branches are fixed: nobody can add one', writes: [] },
  'DELETE /api/branches/:id': { status: [409], why: 'branches are fixed: nobody can remove one', writes: [] },
  'POST /api/inventory/sessions': { status: [400], why: 'a malformed request is turned away first', writes: [] },
  'POST /api/inventory/fast-stock-in/commit': { status: [200, 400], why: 'every line is refused inside the answer', writes: [] },
  'POST /api/inventory-checks/tasks/:id/release': { status: [400, 404], why: 'no such task', writes: [] },
  'POST /api/inventory/rfid/tags': { status: [501], why: 'no reader exists', writes: [] },
  'POST /api/inventory/rfid/sessions': { status: [501], why: 'no reader exists', writes: [] },
  'POST /api/inventory/rfid/sessions/:id/events': { status: [501], why: 'no reader exists', writes: [] },
  'POST /api/inventory/rfid/sessions/:id/apply': { status: [501], why: 'no reader exists', writes: [] },
}
// What the look-only account may read although an account without rights may not.
const LOOK_ONLY_SEES = {
  stock: 'may look at products and inventory', customerName: 'may look at contacts', customerPhone: 'may look at contacts', customerEmail: 'may look at contacts',
  supplierName: 'may look at the supplier section', supplierPhone: 'may look at the supplier section', courierPhone: 'may look at contacts',
  staffName: 'may look at the review queue', noteText: 'may look at the review queue', chatId: 'may look at settings',
}
// Writes that only record the refusal itself or count the attempt.
const REFUSAL_WRITES = ['audit_logs', 'rate_limit_events']

// ---------------------------------------------------------------- the look-only account
/** All pages, no action rights: the view tier where a section has one, otherwise the page switched on with every action of the permission catalog switched off. */
function lookOnlyPermissions() {
  const code = require('esbuild').buildSync({ entryPoints: [path.join(root, '..', 'frontend', 'src', 'utils', 'permissionActions.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'error' }).outputFiles[0].text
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

// ---------------------------------------------------------------- the checks
async function signedOutPass(world, routes, saleId) {
  const failures = []
  let asked = 0
  const base = snapshot(world)
  for (const { method, path: route } of routes) {
    const key = `${method} ${route}`
    const entry = PUBLIC[key]
    for (const body of SAVING.has(method) ? [{}, PLAUSIBLE] : [undefined]) {
      for (const cookie of [{ as: null }, { as: 'admin', token: 'NOT-A-REAL-session' }]) {
        const answer = await ask(world, base, { method, url: fill(route, saleId), body, ...cookie }, asked++)
        const said = `${answer.status}: ${answer.text.slice(0, 160)}`
        if (entry ? !entry.status.includes(answer.status) : answer.status !== 401) failures.push(`${key}: signed out answered ${said}`)
        if (entry?.why === APP_PAGE && answer.text !== PAGE) failures.push(`${key}: the app page holds more than the built page: ${said}`)
        const leaked = markersIn(answer.text)
        if (leaked.length) failures.push(`${key}: the signed-out answer holds ${leaked.join(', ')}: ${said}`)
        const unexpected = answer.changed.filter((table) => !SIGNED_OUT_WRITES[table])
        if (unexpected.length) failures.push(`${key}: signed out changed ${unexpected.join(', ')} (${answer.status})`)
      }
    }
  }
  return { failures: [...new Set(failures)], asked }
}

async function signedInPass(world, routes, saleId, as, { lists, sees, viewer }) {
  const failures = []
  let asked = 0
  let refused = 0
  const changes = new Map()
  const base = snapshot(world)
  for (const { method, path: route } of routes) {
    const key = `${method} ${route}`
    const bodies = SAVING.has(method) ? [{}, BODIES[key]?.(saleId) ?? PLAUSIBLE] : [undefined]
    let everyAnswerRefused = true
    for (const body of bodies) {
      const answer = await ask(world, base, { method, url: fill(route, saleId), body, as }, 1000 + asked++)
      const said = `${answer.status}: ${answer.text.slice(0, 160)}`
      const leaked = markersIn(answer.text).filter((name) => !sees[name])
      if (leaked.length) failures.push(`${key}: the answer holds ${leaked.join(', ')}: ${said}`)
      if (!viewer && !PUBLIC[key] && key !== 'GET /api/files' && /Marked Toner|8850000901/.test(answer.text)) failures.push(`${key}: the answer names a product: ${said}`)
      const refusal = answer.status === 401 || answer.status === 403
      if (!refusal) everyAnswerRefused = false
      const entry = lists.map((list) => list[key]).find(Boolean)
      // An account that may look reads the pages; what it may not do is save.
      const mayAnswer = refusal || (viewer && !SAVING.has(method)) || entry?.status.includes(answer.status) || PUBLIC[key]?.status.includes(answer.status)
      if (!mayAnswer || (RIGHT_ASKED.has(key) && body === bodies[1] && !refusal)) failures.push(`${key}: answered ${said}`)
      const allowed = [...(refusal ? REFUSAL_WRITES : []), ...(entry?.writes || []), ...(PUBLIC[key] ? Object.keys(SIGNED_OUT_WRITES) : []), ...(key === 'POST /api/auth/logout' ? ['user_sessions'] : [])]
      const unexpected = answer.changed.filter((table) => !allowed.includes(table))
      if (unexpected.length) failures.push(`${key}: changed ${unexpected.join(', ')} (${answer.status})`)
      const records = answer.changed.filter((table) => !REFUSAL_WRITES.includes(table) && !SIGNED_OUT_WRITES[table])
      if (records.length) changes.set(key, records.join(', '))
    }
    if (everyAnswerRefused) refused += 1
  }
  return { failures: [...new Set(failures)], asked, refused, changes }
}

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
    await world.send('GET', '/ws', undefined, { as: 'admin', token: 'NOT-A-REAL-session', headers: { Upgrade: 'websocket' } })
  } finally {
    globalThis.Response = Real
    delete globalThis.WebSocketPair
    env.BROADCAST_HUB = hub
  }
  assert.deepEqual(closed, [[4001, 'invalid_session'], [4001, 'invalid_session']], 'the live socket closes a caller without a sign-in')
  assert.equal(reached, 0, 'the hub is not reached without a sign-in')
}

// The control: the same signed-out check on a Worker whose one route has had its sign-in check taken out.
async function control() {
  const world = await createExactWorld({ bindings: BINDINGS, sourceEdits: { bundle: [ROUTES_EDIT, ['.get("/current", requireAuth, ', '.get("/current", ']] } })
  await world.run(async () => {
    const routes = listRoutes().routes.filter((route) => route.path.startsWith('/api/organizations/'))
    const { failures } = await signedOutPass(world, routes)
    assert.ok(failures.length > 0 && failures.every((line) => line.startsWith('GET /api/organizations/current: signed out answered 200')), `the planted fault is reported, and only it:\n${failures.join('\n')}`)
    console.log(`PASS control: with one sign-in check removed, ${routes.length} addresses asked and exactly GET /api/organizations/current is reported`)
  })
  world.dispose()
}

async function main() {
  const shop = await createExactShop({ sourceEdits: { bundle: [ROUTES_EDIT] },bindings: BINDINGS, accounts: { lookonly: { permissions: lookOnlyPermissions() } } })
  const { world } = shop
  seedMarkers(world)
  const sale = await shop.sell({ items: [{ product: 101, quantity: 1 }, { product: 102, quantity: 1 }], payment: [{ method: 'Cash', amount_usd: 17.25 }] })
  assert.ok(sale.status < 300, `a sale to ask about: ${sale.status} ${sale.text.slice(0, 200)}`)
  const saleId = world.row('SELECT max(id) AS id FROM sales').id

  const failed = []
  const part = (title, failures, line) => {
    if (failures.length) failed.push(`${title} (${failures.length}):\n  ${failures.join('\n  ')}`)
    else console.log(`PASS ${title}: ${line}`)
  }
  await world.run(async () => {
    const env = world.live().env
    await env.ASSETS.put('backups/zz-backup.json', MARK.backupBody)
    await env.ASSETS.put('private/portal-submissions/zz.png', MARK.screenshot)
    await world.send('GET', '/api/runtime/version', undefined, { as: null })

    const { all, handlers, routes } = listRoutes()
    const keys = new Set(routes.map((route) => `${route.method} ${route.path}`))
    for (const named of ['POST /api/sales', 'POST /api/returns/bulk', 'GET /api/users', 'POST /api/users', 'POST /api/backups', 'POST /api/settings', 'GET /health', 'GET /ws', 'GET /uploads/*', 'GET /robots.txt']) {
      assert.ok(keys.has(named), `the list of addresses holds ${named}`)
    }
    const savingRaw = handlers.filter((route) => SAVING.has(route.method)).length
    const savingSource = savingRegistrationsInSource()
    assert.ok(savingSource > 200 && savingRaw >= savingSource, `the app holds ${savingRaw} saving handlers, the source registers ${savingSource}`)
    const saving = routes.filter((route) => SAVING.has(route.method)).length
    console.log(`PASS list: ${routes.length} addresses (${saving} saving), ${all.length - handlers.length} middleware entries skipped; ${savingRaw} saving handlers against ${savingSource} registrations in the source`)
    const stale = [...Object.keys(PUBLIC), ...Object.keys(ANY_SIGNED_IN), ...Object.keys(LOOK_ONLY_WRITES)].filter((key) => !keys.has(key))
    assert.deepEqual(stale, [], 'every named entry is an address of the app')

    const out = await signedOutPass(world, routes, saleId)
    for (const url of TRICKS) {
      const answer = await ask(world, snapshot(world), { method: 'GET', url, as: null }, 900)
      if (answer.status === 200 && answer.text !== PAGE) out.failures.push(`GET ${url}: answered 200: ${answer.text.slice(0, 160)}`)
      if (markersIn(answer.text).length) out.failures.push(`GET ${url}: the answer holds ${markersIn(answer.text).join(', ')}`)
    }
    await refusedSocket(world)
    part('signed out', out.failures, `${out.asked} requests and ${TRICKS.length} path tricks, ${Object.keys(PUBLIC).length} public addresses, everything else 401; no table changed but the attempt counters`)

    const none = await signedInPass(world, routes, saleId, 'nobody', { lists: [ANY_SIGNED_IN], sees: {}, viewer: false })
    part('account without rights', none.failures, `${none.asked} requests, ${none.refused} addresses refuse, ${Object.keys(ANY_SIGNED_IN).length} are open to any signed-in account; changes only: ${[...none.changes.keys()].join('; ')}`)

    const look = await signedInPass(world, routes, saleId, 'lookonly', { lists: [LOOK_ONLY_WRITES, ANY_SIGNED_IN], sees: LOOK_ONLY_SEES, viewer: true })
    part('look-only account', look.failures, `${look.asked} requests; changes only: ${[...look.changes].map(([key, tables]) => `${key} (${tables})`).join('; ')}`)
  })
  world.dispose()
  await control()
  assert.equal(failed.length, 0, failed.join('\n'))
}

main().catch((error) => { console.error(error.message || error); process.exit(1) })
