// Product plan gates (lib/productPlan.ts): backup_auto, gdrive, ai.
//
// Every case runs the REAL route or function. For each gated surface:
//   - PRODUCT_PLAN unset: the response equals the same code with the plan
//     check removed (the BASELINE world below, where planHasFeature always
//     answers true), i.e. what origin/main answered. The unset shop must not
//     change by a byte.
//   - the plan below the feature: the exact refusal or skip.
//   - the lowest plan that has the feature: allowed, equal to the baseline.
// The whole suite is then run against a world whose gate is broken: it must
// fail there, so the cases cannot pass vacuously.
//
// Run: node scripts/test-product-plan-gates-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const SRC = path.join(__dirname, '..', 'src')
const ALWAYS_TRUE_GATE = 'export function planHasFeature(env: Env, key: string): boolean {'
const REFUSAL = (feature) => ({ success: false, error: 'This feature is not part of your plan.', code: 'plan_feature_unavailable', feature })

const migrations = loadAll()
const sharedKv = new Map()

function makeWorld({ plan, broken = false, tier = 'paid' }) {
  const raw = openDb(migrations)
  const db = {
    prepare(sql) {
      const stmt = raw.prepare(sql)
      return {
        get: async (p) => stmt.get(p),
        all: async (p) => stmt.all(p),
        run: async (p) => { const info = stmt.run(p); return { changes: info.meta?.changes ?? 0, lastInsertRowid: Number(info.meta?.last_row_id ?? 0) } },
      }
    },
    batch: (items) => raw.batch(items),
    exec: (sql) => raw.exec(sql),
  }
  const world = { raw, user: null }
  const overrides = {
    '../lib/db': { getDb: () => db },
    './db': { getDb: () => db },
    '../lib/auth': { requireAuth: async (c, next) => {
      if (!world.user) return c.json({ success: false, error: 'Not authenticated', code: 'invalid_session' }, 401)
      c.set('user', world.user)
      return next()
    } },
  }
  const cache = new Map()
  function load(rel) {
    if (cache.has(rel)) return cache.get(rel).exports
    const sourcePath = path.join(SRC, rel)
    let text = fs.readFileSync(sourcePath, 'utf8')
    if (broken && rel === 'lib/productPlan.ts') {
      assert.ok(text.includes(ALWAYS_TRUE_GATE), 'the gate signature moved: update this test')
      text = text.replace(ALWAYS_TRUE_GATE, `${ALWAYS_TRUE_GATE}\n  return true`)
    }
    const output = ts.transpileModule(text, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      fileName: sourcePath,
    }).outputText
    const mod = { exports: {} }
    cache.set(rel, mod)
    const localRequire = (request) => {
      if (Object.prototype.hasOwnProperty.call(overrides, request)) return overrides[request]
      if (!request.startsWith('.')) return require(request)
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
      return load(resolved.endsWith('.ts') ? resolved : `${resolved}.ts`)
    }
    new Function('require', 'module', 'exports', output)(localRequire, mod, mod.exports)
    return mod.exports
  }
  const ADMIN = { id: 905, username: 'owner', permissions: JSON.stringify({ all: true }), role_code: null, role_permissions: null }
  raw.prepare(`INSERT INTO users (id, username, name, password, permissions, is_active) VALUES (905, 'owner', 'owner', 'x', @p, 1)`).run({ p: ADMIN.permissions })
  world.user = ADMIN
  const env = {
    DB: raw,
    CACHE: { get: async (k) => (sharedKv.has(k) ? sharedKv.get(k) : null), put: async (k, v) => { sharedKv.set(k, String(v)) }, delete: async (k) => { sharedKv.delete(k) }, list: async () => ({ keys: [], list_complete: true }) },
    GOOGLE_DRIVE_CLIENT_ID: 'client-id.apps.googleusercontent.com',
    AUTH_SESSION_SECRET: 'state-secret-for-tests-only-0123456789',
    APP_ENCRYPTION_KEY: 'a'.repeat(64),
    BUSINESS_OS_ADMIN_URL: 'https://admin.example.test',
    BUSINESS_OS_API_URL: 'https://admin.example.test',
    BUSINESS_OS_PUBLIC_URL: 'https://shop.example.test',
    PLAN_TIER: tier,
    PORTAL_ABUSE_HMAC_SECRET: 'p'.repeat(40),
    ...(plan === undefined ? {} : { PRODUCT_PLAN: plan }),
  }
  const ctx = { waitUntil() {}, passThroughOnException() {} }
  async function request(app, method, pathname, body) {
    const init = { method, headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9', 'Sec-Fetch-Site': 'same-origin' } }
    if (body !== undefined) init.body = JSON.stringify(body)
    const res = await app.request(pathname, init, env, ctx)
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch (_) {}
    return { status: res.status, json, text }
  }
  return { load, env, raw, request, world }
}

const normalize = (value) => JSON.stringify(value)
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
  .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>')
  .replace(/state=[^&"\\]+/g, 'state=<s>')
  .replace(/code_challenge=[^&"\\]+/g, 'code_challenge=<c>')
  .replace(/\\u0026/g, '&')
const shape = (r) => ({ status: r.status, body: normalize(r.json ?? r.text) })

// ---- route inventories (so a route added later cannot slip past) ----------
const routeSource = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8')
function routesOf(rel, prefix) {
  const out = []
  const re = /^app\.(get|post|put|patch|delete)\(\s*(?:'([^']+)'|(DRIVE_OAUTH_CALLBACK_PATH))/gm
  let match
  const text = routeSource(rel)
  while ((match = re.exec(text))) {
    const route = match[2] || '/system/drive-sync/oauth/callback'
    if (route.startsWith(prefix)) out.push({ method: match[1].toUpperCase(), path: route })
  }
  return out
}
const DRIVE_ROUTES = routesOf('routes/compat.ts', '/system/drive-sync/')
const AI_ROUTES = routesOf('routes/ai.ts', '/')
const DRIVE_BODIES = {
  '/system/drive-sync/preferences': { enabled: false },
  '/system/drive-sync/oauth/start': { returnOrigin: 'https://admin.example.test', returnPath: '/' },
}

const tests = []
function check(name, fn) { tests.push({ name, fn }) }

// ---------------------------------------------------------------------------
// The suite: parameterised over the world factory so it can be run against a
// broken gate too.
// ---------------------------------------------------------------------------
async function suite(make) {
  const world = {
    unset: make({ plan: undefined }), blank: make({ plan: '  ' }), invalid: make({ plan: 'platinum' }),
    basic: make({ plan: 'basic' }), pro: make({ plan: 'pro' }), max: make({ plan: 'max' }), ultra: make({ plan: 'ULTRA' }),
    baseline: make({ plan: undefined, broken: true }),
  }

  // ---- inventories -------------------------------------------------------
  assert.ok(DRIVE_ROUTES.length >= 8, `found ${DRIVE_ROUTES.length} drive routes`)
  assert.ok(AI_ROUTES.length >= 6, `found ${AI_ROUTES.length} ai routes`)
  for (const rel of fs.readdirSync(path.join(SRC, 'routes')).filter((f) => f.endsWith('.ts') && f !== 'compat.ts')) {
    assert.ok(!/['"`]\/(api\/)?system\/drive-sync\//.test(routeSource(`routes/${rel}`)), `${rel} must not define a drive-sync route outside the gated compat router`)
  }

  // ---- Google Drive routes ----------------------------------------------
  const drive = (w) => w.load('routes/compat.ts').default
  async function callDrive(w, route) {
    const url = route.path === '/system/drive-sync/oauth/callback' ? `${route.path}?code=abc&state=bad` : route.path
    return w.request(drive(w), route.method, url, route.method === 'GET' ? undefined : (DRIVE_BODIES[route.path] ?? {}))
  }
  const DRIVE_ALWAYS_ALLOWED = new Set(['/system/drive-sync/status', '/system/drive-sync/disconnect', '/system/drive-sync/forget-credentials'])
  for (const route of DRIVE_ROUTES) {
    const label = `${route.method} ${route.path}`
    const base = shape(await callDrive(world.baseline, route))
    for (const name of ['unset', 'blank', 'invalid', 'max', 'ultra']) {
      assert.deepEqual(shape(await callDrive(world[name], route)), base, `${label}: ${name} must equal origin behaviour`)
    }
    for (const name of ['basic', 'pro']) {
      const res = await callDrive(world[name], route)
      if (DRIVE_ALWAYS_ALLOWED.has(route.path)) {
        // Seeing and removing a stored Google connection is allowed on every plan.
        assert.equal(res.status, base.status, `${label} ${name}: allowed, same status as the baseline`)
        assert.ok(res.json?.item && typeof res.json.item === 'object', `${label} ${name}: answers with the connection status`)
        assert.notEqual(res.json?.code, 'plan_feature_unavailable', `${label} ${name}`)
        continue
      }
      assert.equal(res.status, 403, `${label} ${name}`)
      if (route.path.endsWith('/oauth/callback')) {
        assert.match(res.text, /Google Drive is not part of your plan\./)
        assert.match(res.text, /business-os-drive-sync/)
      } else {
        assert.deepEqual(res.json, REFUSAL('gdrive'), `${label} ${name}`)
      }
    }
  }
  // The refused routes did no work: no settings written, no job row.
  // (Disconnect and forget-credentials do write: they clear the connection, which is allowed.) Nothing was switched on.
  assert.equal(world.basic.raw.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'drive_sync_%' AND value IN ('1','true')").get().n, 0)
  assert.equal(world.basic.raw.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'drive_sync_enabled' AND value <> '0'").get().n, 0)

  // Order of checks: sign-in first, then permission, then the plan. A signed-out request on a lower plan gets the same
  // answer as on any plan; a signed-in user without the grant gets the permission refusal, not the plan one.
  for (const route of DRIVE_ROUTES.filter((r) => !r.path.endsWith('/oauth/callback'))) {
    const saved = world.basic.world.user
    world.basic.world.user = null; world.unset.world.user = null
    const anonBasic = shape(await callDrive(world.basic, route))
    const anonUnset = shape(await callDrive(world.unset, route))
    world.basic.world.user = saved; world.unset.world.user = saved
    assert.equal(anonBasic.status, 401, `${route.method} ${route.path}: signed out on basic is not-signed-in`)
    assert.deepEqual(anonBasic, anonUnset, `${route.method} ${route.path}: signed-out answer is the same on every plan`)
    const cashier = { id: 906, username: 'cashier', permissions: '{}', role_code: null, role_permissions: null }
    world.basic.world.user = cashier; world.unset.world.user = cashier
    const denyBasic = shape(await callDrive(world.basic, route))
    const denyUnset = shape(await callDrive(world.unset, route))
    world.basic.world.user = saved; world.unset.world.user = saved
    assert.equal(denyBasic.status, 403, `${route.method} ${route.path}: no grant`)
    assert.deepEqual(denyBasic, denyUnset, `${route.method} ${route.path}: permission refusal comes before the plan one`)
    assert.ok(!denyBasic.body.includes('plan_feature_unavailable'))
  }

  // The public callback keeps its state token when the plan refuses it, and consumes it when the plan allows.
  const minted = await world.unset.request(drive(world.unset), 'POST', '/system/drive-sync/oauth/start', DRIVE_BODIES['/system/drive-sync/oauth/start'])
  assert.equal(minted.status, 200, minted.text)
  const state = new URL(minted.json.url).searchParams.get('state')
  const kvBefore = sharedKv.size
  const refusedCallback = await world.basic.request(drive(world.basic), 'GET', `/system/drive-sync/oauth/callback?code=abc&state=${encodeURIComponent(state)}`)
  assert.equal(refusedCallback.status, 403)
  assert.equal(sharedKv.size, kvBefore, 'a refused callback must not consume the state token')
  const allowedCallback = await world.max.request(drive(world.max), 'GET', `/system/drive-sync/oauth/callback?state=${encodeURIComponent(state)}`)
  assert.equal(allowedCallback.status, 400)
  assert.match(allowedCallback.text, /Missing authorization code from Google\./)
  assert.equal(sharedKv.size, kvBefore - 1, 'the allowed callback consumes it')

  // Shared routes stay open on every plan (manual backup uses them).
  for (const name of ['basic', 'unset']) {
    const w = world[name]
    assert.equal((await w.request(drive(w), 'GET', '/system/jobs')).status, 200, `${name} /system/jobs`)
  }

  // Integration doctor: Drive reads "not in plan", never a fault.
  const doctor = async (w) => (await w.request(drive(w), 'GET', '/system/integration-doctor')).json
  const baseDoctor = await doctor(world.baseline)
  assert.ok(baseDoctor?.checks?.googleDrive, 'doctor answered')
  assert.equal(normalize((await doctor(world.unset)).checks.googleDrive), normalize(baseDoctor.checks.googleDrive))
  assert.equal(normalize((await doctor(world.max)).checks.googleDrive), normalize(baseDoctor.checks.googleDrive))
  const basicDoctor = await doctor(world.basic)
  assert.deepEqual(basicDoctor.checks.googleDrive, { ok: true, status: 'not_in_plan', message: 'Google Drive is not part of your plan.', connected: false })
  // Without a Google client the doctor says so, connected earlier or not. With one its words are the old ones.
  const doctorOf = async (client, token) => {
    const env = world.baseline.env
    const kept = env.GOOGLE_DRIVE_CLIENT_ID
    env.GOOGLE_DRIVE_CLIENT_ID = client
    world.baseline.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('drive_sync_refresh_token', @v)").run({ v: token })
    try { return (await doctor(world.baseline)).checks.googleDrive } finally {
      env.GOOGLE_DRIVE_CLIENT_ID = kept
      world.baseline.raw.prepare("DELETE FROM settings WHERE key = 'drive_sync_refresh_token'").run({})
    }
  }
  const notSetUp = { ok: true, status: 'not_set_up', message: 'Google Drive is not set up for this shop.', connected: false }
  for (const client of [undefined, '  ']) for (const token of ['', 'tok']) assert.deepEqual(await doctorOf(client, token), notSetUp, 'token ' + (token || 'none'))
  assert.deepEqual(await doctorOf('client-id', ''), { ok: true, status: 'optional', message: 'Configured but not connected yet.', connected: false })
  assert.deepEqual(await doctorOf('client-id', 'tok'), { ok: true, status: 'ok', message: 'Connected. Optional off-Cloudflare backup mirror.', connected: true })
  assert.equal(basicDoctor.ok, baseDoctor.ok, 'not-in-plan is not a fault: the verdict is unchanged')

  // ---- AI routes --------------------------------------------------------
  const ai = (w) => w.load('routes/ai.ts').default
  const aiPath = (p) => p.replace(':id', '1')
  const AI_ALWAYS_ALLOWED = new Set(['GET /providers', 'DELETE /providers/:id'])
  for (const route of AI_ROUTES) {
    const label = `${route.method} ${route.path}`
    const call = (w) => w.request(ai(w), route.method, aiPath(route.path), route.method === 'GET' || route.method === 'DELETE' ? undefined : {})
    const base = shape(await call(world.baseline))
    for (const name of ['unset', 'blank', 'invalid', 'max', 'ultra']) assert.deepEqual(shape(await call(world[name])), base, `${label}: ${name}`)
    for (const name of ['basic', 'pro']) {
      const res = await call(world[name])
      if (AI_ALWAYS_ALLOWED.has(label)) {
        assert.deepEqual(shape(res), base, `${label} ${name}: listing and removing stored providers is allowed on every plan`)
        continue
      }
      assert.equal(res.status, 403, `${label} ${name}`)
      assert.deepEqual(res.json, REFUSAL('ai'), `${label} ${name}`)
    }
    const saved = world.basic.world.user
    world.basic.world.user = null; world.unset.world.user = null
    const anonBasic = shape(await call(world.basic)); const anonUnset = shape(await call(world.unset))
    const cashier = { id: 906, username: 'cashier', permissions: '{}', role_code: null, role_permissions: null }
    world.basic.world.user = cashier; world.unset.world.user = cashier
    const denyBasic = shape(await call(world.basic)); const denyUnset = shape(await call(world.unset))
    world.basic.world.user = saved; world.unset.world.user = saved
    assert.equal(anonBasic.status, 401, `${label}: signed out on basic`)
    assert.deepEqual(anonBasic, anonUnset, `${label}: signed-out answer is the same on every plan`)
    assert.deepEqual(denyBasic, denyUnset, `${label}: permission refusal comes before the plan one`)
  }

  // ---- website assistant: config, status, chat ---------------------------
  const portal = (w) => w.load('routes/portal.ts')
  for (const [name, expected] of [['unset', true], ['blank', true], ['invalid', true], ['basic', false], ['pro', false], ['max', true], ['ultra', true]]) {
    const w = world[name]
    assert.equal(portal(w).buildPortalConfig({}, w.env).aiEnabled, expected, `buildPortalConfig aiEnabled ${name}`)
    assert.equal(portal(w).buildPortalConfig({ customer_portal_ai_enabled: 'false' }, w.env).aiEnabled, false, `${name}: the shop's own off switch still works`)
  }
  assert.deepEqual(portal(world.unset).buildPublicPortalConfig({}, world.unset.env), portal(world.baseline).buildPublicPortalConfig({}, world.baseline.env))
  const chat = (w) => w.request(portal(w).default, 'POST', '/ai/chat', { message: 'hello' })
  const baseChat = shape(await chat(world.baseline))
  assert.deepEqual(shape(await chat(world.unset)), baseChat)
  assert.deepEqual(shape(await chat(world.max)), baseChat)
  for (const name of ['basic', 'pro']) {
    const res = await chat(world[name])
    assert.equal(res.status, 403)
    assert.deepEqual(res.json, { error: 'Portal AI is currently disabled' }, 'visitors keep the existing public refusal text')
  }
  assert.notEqual(baseChat.body, normalize({ error: 'Portal AI is currently disabled' }), 'control: an allowed shop gets past the disabled refusal')

  // ---- settings writes of the assistant keys ----------------------------
  const settings = (w) => w.load('routes/settings.ts').default
  const saveWith = (w, body) => w.request(settings(w), 'POST', '/', body)
  const stored = (w, key) => w.raw.prepare('SELECT value FROM settings WHERE key = @key').get({ key })?.value ?? null
  for (const name of ['unset', 'max', 'baseline']) {
    const res = await saveWith(world[name], { customer_portal_ai_title: 'Helper', customer_portal_ai_enabled: 'true' })
    assert.equal(res.status, 200, `${name}: ${res.text}`)
    assert.equal(stored(world[name], 'customer_portal_ai_title'), 'Helper')
  }
  for (const name of ['basic', 'pro']) {
    const res = await saveWith(world[name], { business_name: 'Shop', customer_portal_ai_title: 'Helper' })
    assert.equal(res.status, 403, res.text)
    assert.deepEqual(res.json, REFUSAL('ai'))
    assert.equal(stored(world[name], 'customer_portal_ai_title'), null)
    assert.equal(stored(world[name], 'business_name'), null, 'one refused key refuses the whole save')
    const alias = await saveWith(world[name], { ' Customer_Portal_AI_Prompt ': 'x' })
    assert.equal(alias.status, 403, 'case and space aliases are refused too')
    const normal = await saveWith(world[name], { business_name: 'Shop' })
    assert.equal(normal.status, 200, `${name}: a save without the assistant keys still succeeds: ${normal.text}`)
    assert.equal(stored(world[name], 'business_name'), 'Shop')
  }

  // ---- nightly backup ----------------------------------------------------
  const R2 = () => {
    const objects = new Map()
    return {
      objects,
      async list({ prefix, delimiter }) {
        const out = [...objects.entries()].filter(([k]) => k.startsWith(prefix) && !(delimiter && k.slice(prefix.length).includes(delimiter))).map(([key, v]) => ({ key, size: 1, uploaded: v.uploaded, customMetadata: v.customMetadata }))
        return { objects: out, truncated: false }
      },
      async get(key) { const v = objects.get(key); return v && v.body !== undefined ? { json: async () => JSON.parse(v.body) } : null },
      async head(key) { return objects.get(key) ? { key } : null },
      async delete(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k) },
    }
  }
  const NOW = Date.parse('2026-11-12T15:17:00Z')
  async function runBackup(w, extra = {}) {
    const env = { ...w.env, ...extra, ASSETS: R2() }
    for (let i = 0; i < 14; i += 1) {
      const day = `2026-10-${String(10 + i).padStart(2, '0')}`
      env.ASSETS.objects.set(`backups/cloudflare/business-os-cloudflare-${i}.json`, { uploaded: new Date(`${day}T15:17:00Z`), customMetadata: { source: 'scheduled', scope: 'full', lifecycle: 'none' } })
    }
    let took = 0
    const result = await w.load('lib/backup.ts').maybeRunScheduledBackup(env, NOW, async () => { took += 1; return { key: 'x', status: 'finalized' } })
    return { took, result: JSON.parse(JSON.stringify(result)), left: [...env.ASSETS.objects.keys()].sort() }
  }
  const baseBackup = await runBackup(world.baseline)
  assert.equal(baseBackup.took, 1)
  assert.ok(baseBackup.left.length < 28, 'control: retention pruned in this setup (14 sets seeded)')
  for (const name of ['unset', 'blank', 'invalid', 'max', 'ultra', 'pro']) {
    assert.deepEqual(await runBackup(world[name]), baseBackup, `backup ${name}`)
  }
  const basicBackup = await runBackup(world.basic)
  assert.equal(basicBackup.took, 0, 'no backup is taken')
  assert.deepEqual(Object.keys(basicBackup.result).sort(), ['code', 'latest', 'reason', 'retention', 'skipped'])
  assert.deepEqual({ ...basicBackup.result, retention: null, latest: null }, {
    skipped: true, reason: 'scheduled-backup-not-in-plan', code: 'scheduled_backup_not_in_plan', latest: null, retention: null,
  })
  assert.ok(basicBackup.result.latest && basicBackup.result.latest.finalized, 'latest is the newest finalized set')
  assert.ok(basicBackup.result.retention.removed.length > 0, 'retention pruning still ran')
  assert.deepEqual(basicBackup.left, baseBackup.left, 'retention pruning left the same sets as the baseline')
  const freeAndBasic = await runBackup(make({ plan: 'basic', tier: 'free' }))
  assert.equal(freeAndBasic.result.code, 'scheduled_backup_unavailable_free', 'the Cloudflare free-plan refusal keeps priority')

  // A connected shop, its grant loaded as a cron tick does it.
  async function connectedBackup({ row, fail = false }) {
    const w = make({ plan: 'basic' })
    const env = { PLAN_CONSOLE_URL: 'https://console.example.test' }
    if (row) w.raw.prepare("INSERT INTO system_flags (key, value) VALUES ('plan_grant', @value)").run({ value: JSON.stringify(row) })
    if (fail) w.raw.exec('ALTER TABLE system_flags RENAME TO system_flags_away')
    const error = console.error
    console.error = () => {}
    try { await w.load('lib/planPrime.ts').loadPlanGrant({ ...w.env, ...env }) } finally { console.error = error }
    if (fail) w.raw.exec('ALTER TABLE system_flags_away RENAME TO system_flags')
    return runBackup(w, env)
  }
  const unread = await connectedBackup({ fail: true })
  assert.equal(unread.took, 1, 'grant not readable: the backup is taken')
  // No grant held, PRODUCT_PLAN below the feature: skipped, but the night is not counted as done.
  const noRow = await connectedBackup({})
  assert.equal(noRow.took, 0)
  assert.equal(noRow.result.code, 'scheduled_backup_not_in_plan')
  assert.equal(noRow.result.incomplete, true)
  assert.equal(noRow.result.pollOnly, true)
  // The grant says it is not included: an ordinary finished visit.
  const granted = await connectedBackup({ row: {
    schema: 1, shop: 'bm', serial: 1, definition_version: 1, issued_at: '2026-12-22T09:00:00Z', full: false, enforcement: 'on',
    plan: { key: 'basic', name: { en: 'Basic', km: 'Basic' } }, features: { backup_auto: false }, limits: {}, comes_with: {},
  } })
  assert.equal(granted.took, 0)
  assert.equal(granted.result.code, 'scheduled_backup_not_in_plan')
  assert.equal(granted.result.incomplete, undefined)

  // ---- Drive queue messages and cron step --------------------------------
  const queue = (w) => w.load('queue.ts')
  async function runQueueMessage(w, kind) {
    const events = []
    const logs = []
    const originalLog = console.log
    const originalError = console.error
    console.log = (...a) => logs.push(a.join(' '))
    console.error = () => {}
    try {
      await queue(w).handleBackupQueue({
        messages: [{ body: { kind, jobId: 'no-such-job' }, ack: () => events.push('ack'), retry: () => events.push('retry') }],
      }, w.env)
    } finally { console.log = originalLog; console.error = originalError }
    return { events, logs }
  }
  for (const kind of ['drive-sync', 'drive-restore-stage']) {
    const base = await runQueueMessage(world.baseline, kind)
    assert.deepEqual((await runQueueMessage(world.unset, kind)).events, base.events, `${kind} unset`)
    assert.deepEqual((await runQueueMessage(world.max, kind)).events, base.events, `${kind} max`)
    for (const name of ['basic', 'pro']) {
      const res = await runQueueMessage(world[name], kind)
      assert.deepEqual(res.events, ['ack'], `${kind} ${name}: acknowledged, never retried`)
      assert.equal(res.logs.filter((l) => l.includes(kind)).length, 1, 'one log line')
    }
  }

  for (const [name, expectCalls] of [['basic', false], ['unset', true]]) {
    let called = 0
    const deps = {
      inPlan: () => world[name].load('lib/productPlan.ts').planHasFeature(world[name].env, 'gdrive'),
      scheduleDue: async () => { called += 1; return { due: false, reason: 'not-due' } },
      hasNewBackup: async () => ({ new: false }), authorize: async () => ({ allowed: true }), recordError: async () => {}, enqueue: async () => ({}),
    }
    const result = await world[name].load('lib/driveSyncCron.ts').runScheduledDriveSyncStep(deps)
    assert.equal(called > 0, expectCalls, `${name} drive-sync step`)
    if (!expectCalls) assert.deepEqual(result, { skipped: true, reason: 'drive-sync-not-in-plan', code: 'drive_sync_not_in_plan' })
    else assert.deepEqual(result, { due: false, reason: 'not-due' })
  }
  const withoutInPlan = await world.unset.load('lib/driveSyncCron.ts').runScheduledDriveSyncStep({
    scheduleDue: async () => ({ due: false, reason: 'x' }), hasNewBackup: async () => ({ new: false }), authorize: async () => ({ allowed: true }), recordError: async () => {}, enqueue: async () => ({}),
  })
  assert.deepEqual(withoutInPlan, { due: false, reason: 'x' }, 'callers that pass no inPlan are unchanged')

  // ---- the version readout and cron-health ------------------------------
  const runtime = (w) => w.load('routes/runtime.ts').default
  // The anonymous version readout never carries the plan, on any plan (staff read it from the bootstrap).
  const versionBodies = {}
  for (const name of ['unset', 'basic', 'invalid']) {
    const res = await world[name].request(runtime(world[name]), 'GET', '/version')
    assert.equal('productPlan' in res.json, false, `/version has no productPlan key (${name})`)
    assert.equal('plan' in res.json, false, `/version has no plan key (${name})`)
    assert.equal(res.json.tier, 'paid')
    versionBodies[name] = Object.keys(res.json).sort()
  }
  const baselineVersion = Object.keys((await world.baseline.request(runtime(world.baseline), 'GET', '/version')).json).sort()
  assert.deepEqual(versionBodies.basic, baselineVersion, '/version has exactly the keys it had before the plan existed')
  assert.deepEqual(versionBodies.unset, baselineVersion)
  const iso = new Date().toISOString()
  const stepState = (ids) => JSON.stringify({ cursor: 0, resumeStreak: 0, version: 5, lastSlot: 1, updatedAt: iso,
    steps: Object.fromEntries(ids.map((id) => [id, { startedAt: iso, finishedAt: iso, okAt: iso, error: null, failures: 0, killed: 0, runs: 3 }])) })
  const health = async (w) => {
    const { ROTATION_STEP_IDS, HEAVY_STEP_IDS } = w.load('lib/cronStepIds.ts')
    const { CRON_STATE_KEY, CRON_HEAVY_STATE_KEY } = w.load('lib/cronRotation.ts')
    w.raw.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (@k, @v)').run({ k: CRON_STATE_KEY, v: stepState(ROTATION_STEP_IDS) })
    w.raw.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (@k, @v)').run({ k: CRON_HEAVY_STATE_KEY, v: stepState(HEAVY_STEP_IDS) })
    return (await w.request(runtime(w), 'GET', '/cron-health')).json
  }
  const baseHealth = await health(world.baseline)
  assert.equal(baseHealth.success, true)
  assert.equal(normalize(await health(world.unset)), normalize(baseHealth), 'cron-health is unchanged when the plan is unset')
  assert.equal(normalize(await health(world.max)), normalize(baseHealth))
  const basicHealth = await health(world.basic)
  const row = (h, id) => h.steps.find((s) => s.id === id)
  for (const id of ['backup', 'drive-sync']) {
    assert.equal(row(basicHealth, id).notInPlan, true, `${id} says it is not in the plan`)
    assert.equal(row(basicHealth, id).lastOkAt, null, `${id} no longer claims a last success`)
    assert.equal(row(baseHealth, id).notInPlan, undefined)
  }
  assert.equal(row(basicHealth, 'image-audit').notInPlan, undefined, 'other steps are untouched')
  const proHealth = await health(world.pro)
  assert.equal(row(proHealth, 'backup').notInPlan, undefined)
  assert.equal(row(proHealth, 'drive-sync').notInPlan, true)

  // ---- the bell ----------------------------------------------------------
  const bell = async (w, settingsRows) => {
    for (const [k, v] of Object.entries(settingsRows)) w.raw.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (@k, @v)').run({ k, v })
    const res = await w.request(w.load('routes/notifications.ts').default, 'GET', '/summary')
    assert.equal(res.status, 200, res.text)
    return res.json
  }
  const kinds = (body) => (body.sections || []).flatMap((s) => s.items || []).map((i) => i.kind).sort()
  const { CRON_HEAVY_STATE_KEY } = world.baseline.load('lib/cronRotation.ts')
  const stale = new Date(Date.now() - 400 * 3600 * 1000).toISOString()
  const staleState = JSON.stringify({ cursor: 0, resumeStreak: 0, version: 5, lastSlot: 1, updatedAt: stale,
    steps: { backup: { startedAt: stale, finishedAt: stale, okAt: stale, error: null, failures: 0, killed: 0, runs: 3 } } })
  const baseBell = await bell(world.baseline, { [CRON_HEAVY_STATE_KEY]: staleState })
  assert.ok(kinds(baseBell).includes('system_drive_sync_connect'), 'control: the baseline shop is nagged about Drive')
  assert.ok(kinds(baseBell).includes('system_backup_missing'), 'control: the baseline shop is told the backup is missing')
  assert.deepEqual(kinds(await bell(world.unset, { [CRON_HEAVY_STATE_KEY]: staleState })), kinds(baseBell))
  assert.deepEqual(kinds(await bell(world.max, { [CRON_HEAVY_STATE_KEY]: staleState })), kinds(baseBell))
  const basicBell = await bell(world.basic, { [CRON_HEAVY_STATE_KEY]: staleState })
  assert.deepEqual(kinds(basicBell), kinds(baseBell).filter((k) => k !== 'system_drive_sync_connect' && k !== 'system_backup_missing'))
  const proBell = await bell(world.pro, { [CRON_HEAVY_STATE_KEY]: staleState })
  assert.ok(kinds(proBell).includes('system_backup_missing') && !kinds(proBell).includes('system_drive_sync_connect'), 'pro: backup yes, Drive no')
  const disabledBell = await bell(world.basic, { drive_sync_refresh_token: 'tok', drive_sync_enabled: '0' })
  assert.ok(!kinds(disabledBell).includes('system_drive_sync_disabled'), 'the "turned off" item is suppressed too')
  const baseDisabled = await bell(world.baseline, { drive_sync_refresh_token: 'tok', drive_sync_enabled: '0' })
  assert.ok(kinds(baseDisabled).includes('system_drive_sync_disabled'), 'control')
  // Without a Google client nobody can connect Drive, so nothing in the bell may lead there. The backup alarm stays.
  const clientId = world.baseline.env.GOOGLE_DRIVE_CLIENT_ID
  const driveKinds = (body) => kinds(body).filter((k) => k.startsWith('system_drive_sync'))
  const never = { drive_sync_refresh_token: '', [CRON_HEAVY_STATE_KEY]: staleState }
  const configured = async () => (await world.baseline.request(world.baseline.load('routes/compat.ts').default, 'GET', '/system/drive-sync/status')).json.item.configured
  assert.equal(await configured(), true, 'control: a client is set')
  for (const missing of [undefined, '', '  ']) {
    world.baseline.env.GOOGLE_DRIVE_CLIENT_ID = missing
    const body = await bell(world.baseline, never)
    assert.deepEqual(driveKinds(body), [], 'no client, never connected')
    assert.ok(kinds(body).includes('system_backup_missing'), 'the missing backup is still told')
    assert.deepEqual(driveKinds(await bell(world.baseline, { drive_sync_refresh_token: 'tok', drive_sync_enabled: '0' })), [], 'no client, turned off')
    assert.equal(await configured(), false, 'the page is told that there is no client')
  }
  world.baseline.env.GOOGLE_DRIVE_CLIENT_ID = clientId
  assert.deepEqual(driveKinds(await bell(world.baseline, never)), ['system_drive_sync_connect'], 'control: with a client the reminder is back')
}

check('every gated surface: unset = origin, below plan = refusal, plan = allowed', async () => {
  await suite((o) => makeWorld(o))
})

check('the same suite FAILS against a world whose gate always allows (so it discriminates)', async () => {
  await assert.rejects(() => suite((o) => makeWorld({ ...o, broken: true })), (error) => error.code === 'ERR_ASSERTION', 'a broken gate must be caught by an assertion, not by a crash')
})

check('completeness: every drive-sync and ai route is found and every one is requested above', () => {
  const found = DRIVE_ROUTES.map((r) => `${r.method} ${r.path}`).sort()
  assert.deepEqual(found, [
    'GET /system/drive-sync/oauth/callback', 'GET /system/drive-sync/status', 'POST /system/drive-sync/disconnect',
    'POST /system/drive-sync/forget-credentials', 'POST /system/drive-sync/jobs', 'POST /system/drive-sync/oauth/start',
    'POST /system/drive-sync/preferences', 'POST /system/drive-sync/restore-stage/jobs',
  ])
  assert.deepEqual(AI_ROUTES.map((r) => `${r.method} ${r.path}`).sort(), [
    'DELETE /providers/:id', 'GET /providers', 'GET /responses', 'POST /providers', 'POST /providers/:id/test', 'PUT /providers/:id',
  ])
  const ai = routeSource('routes/ai.ts')
  const gateAt = ai.indexOf("planGate(c, 'ai')")
  assert.ok(gateAt > -1 && gateAt < ai.indexOf("app.get('/providers'"), 'the ai gate is registered before every route')
  const compat = routeSource('routes/compat.ts')
  const handlerBody = (start) => compat.slice(compat.indexOf(start), compat.indexOf('\napp.', compat.indexOf(start) + 10))
  for (const start of ["app.post('/system/drive-sync/preferences'", "app.post('/system/drive-sync/oauth/start'", "app.post('/system/drive-sync/jobs'", "app.post('/system/drive-sync/restore-stage/jobs'"]) {
    const body = handlerBody(start)
    assert.ok(body.includes('driveNotInPlan(c)'), `${start} checks the plan`)
    assert.ok(body.indexOf('driveNotInPlan(c)') > Math.max(body.indexOf('denyUnless'), body.indexOf('hasPermission(')), `${start}: the plan is checked after the permission`)
  }
  for (const start of ["app.post('/system/drive-sync/disconnect'", "app.post('/system/drive-sync/forget-credentials'", "app.get('/system/drive-sync/status'"]) {
    assert.ok(!handlerBody(start).includes('driveNotInPlan'), `${start} is never plan-gated`)
  }
})

check('wiring: the rotation step and the queue pass the plan through', () => {
  assert.match(routeSource('index.ts'), /inPlan: \(\) => planHasFeature\(env, 'gdrive'\)/)
  assert.match(routeSource('queue.ts'), /!planHasFeature\(env, 'gdrive'\)/)
})

async function main() {
  let failed = 0
  for (const t of tests) {
    try { await t.fn(); console.log(`PASS ${t.name}`) } catch (error) { failed += 1; console.log(`FAIL ${t.name}\n  ${String(error.stack || error.message).split('\n').slice(0, 6).join('\n  ')}`) }
  }
  if (failed) { console.log(`test-product-plan-gates-pure.cjs FAILED (${failed})`); process.exit(1) }
  console.log(`test-product-plan-gates-pure.cjs: ${tests.length} checks passed`)
}
main()
