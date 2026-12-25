// lib/planGuard.ts and lib/planGuardMap.ts: one guard form, and a table of
// where it stands. The route files are read against the table, so a new write
// route in a listed file, or a listed route that lost its guard, fails here.
// Every behaviour case runs the REAL route; the whole behaviour suite is then
// run against a guard that always allows and must fail there.
//
// Run: node scripts/test-plan-guard-map-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const SRC = path.join(__dirname, '..', 'src')
const source = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8')
const migrations = loadAll()
const REFUSAL = (feature) => ({ success: false, error: 'This feature is not part of your plan.', code: 'plan_feature_unavailable', feature })

// `broken`: planGate always allows. `editMap` changes the table before lib/productPlan.ts reads it.
function makeWorld({ plan, enforcement, broken = false, editMap } = {}) {
  const raw = openDb(migrations)
  const statements = []
  const db = {
    prepare(sql) {
      statements.push(sql)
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
  const world = { raw, statements, user: null }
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
    let text = source(rel)
    if (broken && rel === 'lib/planGuard.ts') {
      const next = text.replace('if (!planHasFeature(c.env, key)) return', 'if (key) return null\n  if (false) return')
      assert.notEqual(next, text, 'the guard moved: update this test')
      text = next
    }
    const output = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: sourcePath }).outputText
    const mod = { exports: {} }
    cache.set(rel, mod)
    const localRequire = (request) => {
      if (Object.prototype.hasOwnProperty.call(overrides, request)) return overrides[request]
      if (!request.startsWith('.')) return require(request)
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
      return load(resolved.endsWith('.ts') ? resolved : `${resolved}.ts`)
    }
    new Function('require', 'module', 'exports', output)(localRequire, mod, mod.exports)
    if (editMap && rel === 'lib/planGuardMap.ts') editMap(mod.exports.PLAN_GUARD_MAP)
    return mod.exports
  }
  const ADMIN = { id: 905, username: 'owner', permissions: JSON.stringify({ all: true }), role_code: null, role_permissions: null }
  raw.prepare(`INSERT INTO users (id, username, name, password, permissions, is_active) VALUES (905, 'owner', 'owner', 'x', @p, 1)`).run({ p: ADMIN.permissions })
  world.user = ADMIN
  const kv = new Map()
  const env = {
    DB: raw,
    CACHE: { get: async (k) => (kv.has(k) ? kv.get(k) : null), put: async (k, v) => { kv.set(k, String(v)) }, delete: async (k) => { kv.delete(k) }, list: async () => ({ keys: [], list_complete: true }) },
    GOOGLE_DRIVE_CLIENT_ID: 'client-id.apps.googleusercontent.com',
    AUTH_SESSION_SECRET: 'state-secret-for-tests-only-0123456789',
    APP_ENCRYPTION_KEY: 'a'.repeat(64),
    BUSINESS_OS_ADMIN_URL: 'https://admin.example.test',
    BUSINESS_OS_API_URL: 'https://admin.example.test',
    BUSINESS_OS_PUBLIC_URL: 'https://shop.example.test',
    PLAN_TIER: 'paid',
    ...(plan === undefined ? {} : { PRODUCT_PLAN: plan }),
    ...(enforcement === undefined ? {} : { PLAN_ENFORCEMENT: enforcement }),
  }
  const ctx = { waitUntil() {}, passThroughOnException() {} }
  async function request(rel, method, pathname, body) {
    const init = { method, headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9', 'Sec-Fetch-Site': 'same-origin' } }
    if (body !== undefined && method !== 'GET' && method !== 'DELETE') init.body = JSON.stringify(body)
    statements.length = 0
    const res = await load(rel).default.request(pathname, init, env, ctx)
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch (_) {}
    return { status: res.status, json, text, statements: [...statements] }
  }
  return Object.assign(world, { env, load, request })
}

const normalize = (value) => String(value)
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
  .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, '<time>')
  .replace(/state=[^&"\\]+/g, 'state=<s>')
  .replace(/code_challenge=[^&"\\]+/g, 'code_challenge=<c>')
const answer = (r) => ({ status: r.status, body: normalize(r.text), statements: r.statements.length })

// ---- the source files against the table -----------------------------------
const ROUTE = /^app\.(get|post|put|patch|delete|all|on)\(\s*(?:'([^']+)'|(DRIVE_OAUTH_CALLBACK_PATH))/gm
function routesOf(text) {
  const found = [...text.matchAll(ROUTE)].map((m) => ({ id: `${m[1].toUpperCase()} ${m[2] || '/system/drive-sync/oauth/callback'}`, method: m[1].toUpperCase(), at: m.index }))
  return found.map((r) => {
    const next = text.indexOf('\napp.', r.at + 4)
    return { ...r, body: text.slice(r.at, next < 0 ? text.length : next) }
  })
}
const PERMISSION = /denyUnless\(|hasPermission\(|settingsPermissionRefusal\(user, attemptedKeys\)/
const PUBLIC_ROUTES = new Set(['GET /system/drive-sync/oauth/callback'])

function tableProblems(map, openRoutes, pending, definition, read) {
  const problems = []
  const guards = Object.entries(map).flatMap(([key, entry]) => entry.guarded.map((g) => ({ key, ...g })))
  const listed = [...guards.filter((g) => g.route), ...Object.values(map).flatMap((e) => e.open), ...openRoutes]
  // 1. every guard is where the table says, after the permission check
  for (const guard of guards) {
    const text = read(guard.file)
    const at = `${guard.key} ${guard.file} ${guard.route || '(job)'}`
    if (!guard.route) { if (!text.includes(guard.call)) problems.push(`${at} lacks ${guard.call}`); continue }
    const routes = routesOf(text)
    const route = routes.find((r) => r.id === guard.route)
    if (!route) { problems.push(`${at}: no such route`); continue }
    if (guard.at === 'middleware') {
      const call = text.indexOf(guard.call)
      const permission = text.search(PERMISSION)
      if (call < 0 || call > routes[0].at) problems.push(`${at}: ${guard.call} is not in a middleware before the routes`)
      else if (permission < 0 || permission > call) problems.push(`${at}: the plan is asked before the permission`)
      continue
    }
    const call = route.body.indexOf(guard.call)
    if (call < 0) { problems.push(`${at} lacks ${guard.call}`); continue }
    if (PUBLIC_ROUTES.has(guard.route)) continue
    const permission = route.body.search(PERMISSION)
    if (permission < 0 || permission > call) problems.push(`${at}: the plan is asked before the permission`)
  }
  const drive = read('routes/compat.ts')
  if (!drive.includes("function driveNotInPlan(c: any) {\n  return planGate(c, 'gdrive')\n}")) problems.push('driveNotInPlan must be planGate for gdrive')
  // 2. every write route of a listed file is decided, and nothing listed is gone
  const files = [...new Set(listed.map((r) => r.file))]
  for (const file of files) {
    const routes = routesOf(read(file))
    for (const route of routes) {
      if (route.method !== 'GET' && !listed.some((r) => r.file === file && r.route === route.id)) problems.push(`${file} ${route.id} is neither guarded nor listed as open`)
    }
    for (const entry of listed.filter((r) => r.file === file)) if (!routes.some((r) => r.id === entry.route)) problems.push(`${file} ${entry.route} is listed but does not exist`)
  }
  for (const entry of [...Object.values(map).flatMap((e) => e.open), ...openRoutes]) if (!entry.reason) problems.push(`${entry.file} ${entry.route} is open without a reason`)
  // 3. which features have a guard
  for (const feature of definition.features) {
    const guarded = !!map[feature.key]?.guarded.length
    const waiting = pending.includes(feature.key)
    if (feature.kind === 'switch' && feature.status !== 'planned') {
      if (guarded === waiting) problems.push(`${feature.key} needs a guard or a place in the pending list, not both`)
    } else if (guarded || waiting) problems.push(`${feature.key} is ${feature.status} ${feature.kind} and must have no guard`)
  }
  for (const key of [...Object.keys(map), ...pending]) if (!definition.features.some((f) => f.key === key)) problems.push(`${key} is not a feature`)
  return problems
}

const tableWorld = makeWorld()
const { PLAN_GUARD_MAP: MAP, PLAN_OPEN_ROUTES: OPEN, PLAN_GUARDS_PENDING: PENDING } = tableWorld.load('lib/planGuardMap.ts')
const DEFINITION = tableWorld.load('lib/planDefinition.generated.ts').PLAN_DEFINITION
const problemsWith = ({ map = MAP, open = OPEN, pending = PENDING, edit } = {}) => tableProblems(map, open, pending, DEFINITION, (file) => {
  const text = source(file).replace(/\r\n/g, '\n')
  return edit && edit.file === file ? edit.change(text) : text
})

const tests = []
const check = (name, fn) => tests.push({ name, fn })

check('the source files match the table', () => assert.deepEqual(problemsWith(), []))

check('the table checks catch: a new write route, a removed guard, a guard before the permission, a stale row, a feature left out', () => {
  const caught = (name, options, words) => {
    const found = problemsWith(options)
    assert.ok(found.some((p) => p.includes(words)), `${name}: wanted "${words}", got ${JSON.stringify(found)}`)
  }
  const added = (file) => ({ file, change: (t) => `${t}\napp.post('/brand-new', (c) => c.json({}))\n` })
  for (const file of ['routes/ai.ts', 'routes/compat.ts', 'routes/settings.ts']) caught('new route', { edit: added(file) }, `${file} POST /brand-new is neither`)
  caught('ai middleware gone', { edit: { file: 'routes/ai.ts', change: (t) => t.replace("planGate(c, 'ai')", 'null') } }, 'is not in a middleware')
  caught('settings guard gone', { edit: { file: 'routes/settings.ts', change: (t) => t.replace("planGate(c, 'ai')", 'null') } }, 'routes/settings.ts POST / lacks')
  caught('drive guard gone', { edit: { file: 'routes/compat.ts', change: (t) => t.replace(/const notInPlan = driveNotInPlan\(c\)/, 'const notInPlan = null') } }, 'lacks driveNotInPlan')
  caught('plan before permission', { edit: { file: 'routes/compat.ts', change: (t) => t.replace("const denied = denyUnless(c, 'drive_credentials')\n  if (denied) return denied\n  const notInPlan = driveNotInPlan(c)", "const notInPlan = driveNotInPlan(c)\n  const denied = denyUnless(c, 'drive_credentials')\n  if (denied) return denied") } }, 'before the permission')
  caught('stale row', { open: [...OPEN, { file: 'routes/ai.ts', route: 'POST /gone', reason: 'x' }] }, 'does not exist')
  caught('feature left out', { pending: PENDING.filter((k) => k !== 'telegram') }, 'telegram needs a guard or a place')
  caught('planned feature guarded', { pending: [...PENDING, 'own_brand'] }, 'own_brand is planned')
})

check('ENFORCED_FEATURES is the table, and the three of the first stage are refused from PRODUCT_PLAN alone', () => {
  const P = tableWorld.load('lib/productPlan.ts')
  assert.deepEqual([...P.ENFORCED_FEATURES], Object.keys(MAP))
  assert.deepEqual(Object.entries(MAP).filter(([, e]) => e.fromPlanAlone).map(([k]) => k), ['backup_auto', 'gdrive', 'ai'])
})

// ---- behaviour: the real routes -------------------------------------------
const BODIES = {
  'POST /system/drive-sync/preferences': { enabled: false },
  'POST /system/drive-sync/oauth/start': { returnOrigin: 'https://admin.example.test', returnPath: '/' },
  'POST /': { business_name: 'Shop', customer_portal_ai_title: 'Helper' },
}
const ROUTE_GUARDS = Object.entries(MAP).flatMap(([key, e]) => e.guarded.filter((g) => g.route).map((g) => ({ key, ...g })))
const callRoute = (world, guard) => {
  const [method, route] = guard.route.split(' ')
  const url = route.replace(':id', '1') + (route.endsWith('/callback') ? '?code=abc&state=bad' : '')
  return world.request(guard.file, method, url, BODIES[guard.route] || {})
}

async function behaviour(make) {
  assert.ok(ROUTE_GUARDS.length >= 9)
  for (const guard of ROUTE_GUARDS) {
    const at = `${guard.key} ${guard.route}`
    const refused = await callRoute(make({ plan: 'basic' }), guard)
    assert.equal(refused.status, 403, `${at} without the feature`)
    if (guard.route.endsWith('/callback')) assert.match(refused.text, /Google Drive is not part of your plan\./, at)
    else assert.deepEqual(refused.json, REFUSAL(guard.key), at)
    // Today's answer is the code with a guard that always allows.
    const today = answer(await callRoute(makeWorld({ broken: true }), guard))
    assert.deepEqual(answer(await callRoute(make({ plan: 'max' }), guard)), today, `${at} with the feature`)
    assert.deepEqual(answer(await callRoute(make({}), guard)), today, `${at} unconnected and unset: same bytes, same statements`)
    assert.deepEqual(answer(await callRoute(make({ enforcement: 'on' }), guard)), today, `${at} unset stays ultra even told to enforce`)
  }
  // The open rows answer the same without the feature, and run the same statements.
  for (const row of Object.values(MAP).flatMap((e) => e.open)) {
    const [method, route] = row.route.split(' ')
    const url = route.replace(':id', '1')
    const without = await make({ plan: 'basic' }).request(row.file, method, url, {})
    assert.ok(!without.text.includes('plan_feature_unavailable'), `${row.route} stays open`)
  }
  // Every ai route of an unconnected, unset shop: bytes and statements as today, the two open ones too.
  for (const [method, url] of [['GET', '/providers'], ['POST', '/providers'], ['PUT', '/providers/1'], ['POST', '/providers/1/test'], ['DELETE', '/providers/1'], ['GET', '/responses']]) {
    const today = await makeWorld({ broken: true }).request('routes/ai.ts', method, url, {})
    const now = await make({}).request('routes/ai.ts', method, url, {})
    assert.deepEqual(answer(now), answer(today), `${method} ${url}`)
    assert.deepEqual(now.statements, today.statements, `${method} ${url}`)
  }

  // Settings: refused only when an assistant value CHANGES.
  const w = make({ plan: 'basic' })
  const save = (body) => w.request('routes/settings.ts', 'POST', '/', body)
  const stored = (key) => w.raw.prepare('SELECT value FROM settings WHERE key = @key').get({ key })?.value ?? null
  w.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('customer_portal_ai_title', 'Kept')").run()
  const oldTab = await save({ business_name: 'Shop', customer_portal_ai_title: 'Kept' })
  assert.equal(oldTab.status, 200, `a form that resends the stored value saves: ${oldTab.text}`)
  assert.equal(stored('business_name'), 'Shop')
  const changed = await save({ business_name: 'Other', customer_portal_ai_title: 'New' })
  assert.deepEqual(changed.json, REFUSAL('ai'))
  assert.equal(changed.status, 403)
  assert.equal(stored('business_name'), 'Shop', 'nothing of a refused save is written')
  assert.equal(stored('customer_portal_ai_title'), 'Kept')
  assert.equal((await save({ customer_portal_ai_title: '' })).status, 403, 'clearing is a change')
  w.user = { id: 906, username: 'cashier', permissions: '{}', role_code: null, role_permissions: null }
  const denied = await save({ customer_portal_ai_title: 'New' })
  assert.equal(denied.status, 403)
  assert.ok(!denied.text.includes('plan_feature_unavailable'), 'no permission is answered before the plan')
}

check('behaviour: refused without the feature, today\'s answer with it and when unconnected and unset', () => behaviour((o) => makeWorld(o)))

check('the same behaviour suite FAILS against a guard that always allows', async () => {
  await assert.rejects(() => behaviour((o) => makeWorld({ ...o, broken: true })), (error) => error.code === 'ERR_ASSERTION')
})

// ---- off, watch, on -------------------------------------------------------
// telegram as a later change would add it: refused only when the shop enforces.
const later = (map) => { map.telegram = { fromPlanAlone: false, guarded: [], open: [] } }
const fakeContext = (env) => ({ env, json: (body, status) => ({ body, status }) })

check('planGate and planHasFeature honour off, watch and on for a feature that needs enforcement', () => {
  for (const [enforcement, refused, counted] of [[undefined, false, 0], ['off', false, 0], ['watch', false, 1], ['ON ', true, 0], ['nonsense', false, 0]]) {
    const w = makeWorld({ plan: 'basic', enforcement, editMap: later })
    const guard = w.load('lib/planGuard.ts')
    const result = guard.planGate(fakeContext(w.env), 'telegram')
    assert.deepEqual(result, refused ? { body: REFUSAL('telegram'), status: 403 } : null, String(enforcement))
    assert.equal(w.load('lib/productPlan.ts').planHasFeature(w.env, 'telegram'), !refused, String(enforcement))
    assert.equal(guard.watchedPlanRefusals().telegram || 0, counted, String(enforcement))
    assert.deepEqual(guard.planGate(fakeContext(w.env), 'ai'), { body: REFUSAL('ai'), status: 403 }, 'the first three are refused from the plan alone')
  }
  const included = makeWorld({ plan: 'pro', enforcement: 'watch', editMap: later }).load('lib/planGuard.ts')
  assert.equal(included.planGate(fakeContext({ PRODUCT_PLAN: 'pro', PLAN_ENFORCEMENT: 'watch' }), 'telegram'), null)
  assert.deepEqual(included.watchedPlanRefusals(), {}, 'an included feature is not counted')
})

check('limitGate: no number means no count; over the number is refused only when enforcing', async () => {
  const run = async ({ plan = 'basic', enforcement = 'on', max = 3, key = 'staff', used = 3, adding = 1 }) => {
    const w = makeWorld({ plan, enforcement })
    const limit = w.load('lib/planDefinition.generated.ts').PLAN_DEFINITION.limits.find((l) => l.key === key)
    if (limit) limit.values[plan] = max
    let counts = 0
    const guard = w.load('lib/planGuard.ts')
    const result = await guard.limitGate(fakeContext(w.env), key, adding, async () => { counts += 1; return used })
    return { result, counts, watched: guard.watchedPlanRefusals() }
  }
  assert.deepEqual(await run({ used: 2 }), { result: null, counts: 1, watched: {} })
  assert.deepEqual((await run({ used: 3 })).result, { status: 403, body: { success: false, error: 'You have reached the limit of your plan.', code: 'plan_limit_reached', limit: 'staff', used: 3, max: 3 } })
  assert.equal((await run({ used: 2, adding: 2 })).result.status, 403)
  assert.deepEqual(await run({ used: 9, enforcement: 'watch' }), { result: null, counts: 1, watched: { staff: 1 } })
  for (const quiet of [{ max: null }, { enforcement: 'off' }, { enforcement: undefined }, { key: 'sales_month' }, { key: 'no_such_limit' }]) {
    assert.deepEqual(await run({ used: 9999, ...quiet, ...(quiet.enforcement === undefined && 'enforcement' in quiet ? { enforcement: '' } : {}) }), { result: null, counts: 0, watched: {} }, JSON.stringify(quiet))
  }
})

async function main() {
  let failed = 0
  for (const t of tests) {
    try { await t.fn(); console.log(`PASS ${t.name}`) } catch (error) { failed += 1; console.log(`FAIL ${t.name}\n  ${String(error.stack || error.message).split('\n').slice(0, 8).join('\n  ')}`) }
  }
  if (failed) { console.log(`test-plan-guard-map-pure.cjs FAILED (${failed})`); process.exit(1) }
  console.log(`test-plan-guard-map-pure.cjs: ${tests.length} checks passed`)
}
main()
