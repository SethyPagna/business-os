// A request can be sent back with a reason (routes/reviewQueue.ts, lib/pendingActions.ts): it stays open, leaves "For me",
// comes back to the person who asked, who sends it again or withdraws it. A reviewer may still approve it.
//
// Run (from cloudflare/): node scripts/test-review-send-back-pure.cjs

const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const db = openDb(loadAll())
const dbForLib = {
  prepare(sql) {
    const stmt = db.prepare(sql)
    return {
      get: async (params) => stmt.get(params),
      all: async (params) => stmt.all(params) ?? [],
      run: async (params) => { const r = stmt.run(params); return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) } },
    }
  },
}

const noop = () => new Proxy(function () {}, { get: (_t, key) => key === '__esModule' ? false : noop(), apply: () => undefined })
function load(relPath, stubs) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', relPath), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', outputText)(mod.exports, (name) => name in stubs ? stubs[name] : name === 'hono' ? require('hono') : noop(), mod)
  return mod.exports
}

const audits = []
// Set to act between an approve's change and its mark, as another request would.
let whileApplying = null
const lib = load('lib/pendingActions.ts', { './db': { getDb: () => dbForLib } })
const route = load('routes/reviewQueue.ts', {
  '../lib/db': { getDb: () => dbForLib },
  '../lib/pendingActions': lib,
  '../lib/actorSnapshot': { actorSnapshot: (user) => `user${user.id}` },
  '../lib/audit': { audit: async (_env, userId, _name, action, entity, id) => { audits.push([userId, action, entity, id]) } },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/reviewApply': { applyApprovedPendingAction: async () => { if (whileApplying) await whileApplying(); return { pendingActionMarkedAtomically: false } }, productRemovePendingPointer: () => null },
  '../lib/discountApproval': { reviewRowShown: (row) => row, canApproveDiscount: (user) => user.review === 'full' },
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', c.env.user); await next() } },
  '../lib/permissions': { hasPermission: (user, key) => user.review === 'full' && key === 'review', getPermissionTier: (user, key) => key === 'review' ? user.review : 'full', getActionTier: () => 'full' },
  '../lib/acquisitionCostAccess': { acquisitionCostResponses: async (_c, next) => next(), canViewAcquisitionCosts: () => true, hasAcquisitionCostInput: () => false },
}).default

const REVIEWER = { id: 1, review: 'full' }
const OTHER_REVIEWER = { id: 5, review: 'full' }
const VIEWER = { id: 3, review: 'view' }
const ASKER = { id: 2, review: 'none' }
const STRANGER = { id: 6, review: 'none' }
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} }
const get = async (user, url) => {
  const response = await route.request(url, {}, { user }, ctx)
  return { status: response.status, body: await response.json() }
}
const post = async (user, url, body) => {
  const response = await route.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, { user }, ctx)
  const text = await response.text()
  try { return { status: response.status, body: JSON.parse(text) } } catch { return { status: response.status, body: { text } } }
}

const insert = db.prepare(`INSERT INTO pending_actions (section, action_type, entity_type, entity_id, payload_json, status, requested_by, requested_by_name)
  VALUES (@section, @action_type, @entity_type, 1, '{}', @status, @by, 'x')`)
const add = (by, { status = 'open', section = 'products', action = 'update', entity = 'product' } = {}) =>
  Number(insert.run({ section, action_type: action, entity_type: entity, status, by }).meta.last_row_id)
const rowOf = (id) => db.prepare('SELECT * FROM pending_actions WHERE id = @id').get({ id })
const waiting = async (user) => (await get(user, '/waiting-count')).body
const idsOf = async (user, url) => (await get(user, url)).body.data.map((row) => row.id)

async function main() {
  for (const user of [REVIEWER, ASKER, VIEWER, OTHER_REVIEWER, STRANGER]) {
    db.prepare("INSERT OR REPLACE INTO users(id, username, name, password, is_active) VALUES(@id, @name, @name, 'x', 1)").run({ id: user.id, name: `user${user.id}` })
  }
  const first = add(ASKER.id), second = add(ASKER.id)
  const discount = add(ASKER.id, { section: 'pos', action: 'discount', entity: 'sale' })
  const own = add(REVIEWER.id)
  const answered = add(ASKER.id, { status: 'approved' })

  assert.strictEqual((await post(VIEWER, `/${first}/send-back`, { reason: 'x' })).status, 403)
  assert.strictEqual((await post(ASKER, `/${first}/send-back`, { reason: 'x' })).status, 403)
  for (const [body, code] of [[{}, 'reason_required'], [{ reason: '   ' }, 'reason_required'], [{ reason: 7 }, 'invalid_reason'], [{ reason: 'x'.repeat(513) }, 'reason_too_long']]) {
    const refused = await post(REVIEWER, `/${first}/send-back`, body)
    assert.strictEqual(refused.status, 400, JSON.stringify(body))
    assert.strictEqual(refused.body.code, code)
  }
  assert.strictEqual((await post(REVIEWER, `/${own}/send-back`, { reason: 'x' })).body.code, 'review_own_request')
  assert.strictEqual((await post(REVIEWER, `/${discount}/send-back`, { reason: 'x' })).status, 400)
  assert.strictEqual((await post(REVIEWER, `/${answered}/send-back`, { reason: 'x' })).body.code, 'review_already_decided')
  assert.strictEqual((await post(REVIEWER, '/999999/send-back', { reason: 'x' })).status, 404)
  assert.strictEqual(rowOf(first).reject_reason, null)
  console.log('PASS only a full reviewer sends back, with a short reason, never their own request, a discount or an answered one')

  assert.strictEqual((await waiting(REVIEWER)).count, 3, 'first, second and the discount wait')
  const sent = await post(REVIEWER, `/${first}/send-back`, { reason: 'Wrong price' })
  assert.strictEqual(sent.status, 200, JSON.stringify(sent.body))
  assert.deepStrictEqual([sent.body.data.status, sent.body.data.reject_reason, sent.body.data.reviewed_by_name], ['open', 'Wrong price', 'user1'])
  assert.ok(sent.body.data.reviewed_at)
  assert.strictEqual((await post(OTHER_REVIEWER, `/${first}/send-back`, { reason: 'again' })).body.code, 'review_already_decided')
  assert.ok(!(await idsOf(REVIEWER, '/?scope=for_me&page=1')).includes(first), 'it leaves For me')
  assert.ok((await idsOf(REVIEWER, '/?status=open')).includes(first), 'the Review page still lists it')
  assert.strictEqual((await waiting(REVIEWER)).count, 2)
  assert.deepStrictEqual(await waiting(ASKER), { success: true, count: 1, returned: 1 })
  assert.deepStrictEqual(await waiting(STRANGER), { success: true, count: 0, returned: 0 })
  assert.strictEqual((await get(ASKER, '/mine')).body.data.find((row) => row.id === first).reject_reason, 'Wrong price')
  console.log('PASS a request sent back leaves For me and is counted for the person who asked')

  assert.strictEqual((await post(STRANGER, `/${first}/resubmit`, {})).status, 404)
  assert.strictEqual((await post(ASKER, `/${second}/resubmit`, {})).status, 404, 'a request that still waits cannot be sent again')
  assert.strictEqual((await post(ASKER, `/${first}/resubmit`, {})).status, 200)
  assert.deepStrictEqual([rowOf(first).status, rowOf(first).reject_reason, rowOf(first).reviewed_by, rowOf(first).reviewed_at], ['open', 'Wrong price', REVIEWER.id, null], 'the note stays; only its time goes')
  assert.ok((await idsOf(REVIEWER, '/?scope=for_me&page=1')).includes(first), 'it waits again')
  assert.strictEqual((await waiting(ASKER)).count, 0)
  console.log('PASS the person who asked sends it again, and it waits for a reviewer again')

  await post(REVIEWER, `/${first}/send-back`, { reason: 'Again' })
  await post(REVIEWER, `/${second}/send-back`, { reason: 'Which branch?' })
  assert.strictEqual((await post(STRANGER, `/${second}/withdraw`)).status, 404)
  assert.strictEqual((await post(ASKER, `/${own}/withdraw`)).status, 404)
  assert.strictEqual((await post(ASKER, `/${discount}/withdraw`)).status, 404, 'only a request that was sent back')
  const withdrawn = await post(ASKER, `/${second}/withdraw`)
  assert.strictEqual(withdrawn.status, 200, JSON.stringify(withdrawn.body))
  assert.deepStrictEqual([rowOf(second).status, rowOf(second).reviewed_by, rowOf(second).reject_reason], ['rejected', ASKER.id, null])
  assert.strictEqual((await waiting(ASKER)).count, 1)
  assert.strictEqual((await post(REVIEWER, `/${second}/approve`)).status, 409, 'a withdrawn request is not approved')
  console.log('PASS the person who asked withdraws it')

  const approved = await post(OTHER_REVIEWER, `/${first}/approve`, { version: rowOf(first).updated_at })
  assert.strictEqual(approved.status, 200, JSON.stringify(approved.body))
  assert.deepStrictEqual([rowOf(first).status, rowOf(first).reviewed_by], ['approved', OTHER_REVIEWER.id])
  assert.strictEqual((await waiting(ASKER)).count, 0)
  assert.strictEqual((await post(ASKER, `/${first}/resubmit`, {})).status, 404)
  assert.strictEqual((await post(ASKER, `/${first}/withdraw`)).status, 404)
  console.log('PASS a sent back request may still be approved, and is then closed to the person who asked')

  assert.deepStrictEqual(audits.map(([userId, action, entity, id]) => [userId, action, entity, id]), [
    [1, 'send_back', 'pending_action', first], [2, 'resubmit', 'pending_action', first], [1, 'send_back', 'pending_action', first],
    [1, 'send_back', 'pending_action', second], [2, 'withdraw', 'pending_action', second], [5, 'approve', 'pending_action', first],
  ])
  const auditRules = load('lib/audit.ts', {})
  for (const action of ['send_back', 'withdraw']) assert.ok(auditRules.AUDIT_RETENTION_KEPT_WORDS_ENTITY_ACTIONS.pending_action.includes(action), `${action} is kept`)
  console.log('PASS every step is one history line, and the words stay')

  // Withdrawn while an approve was making the change: the change is made, so the row does not read "withdrawn".
  const raced = add(ASKER.id)
  await post(REVIEWER, `/${raced}/send-back`, { reason: 'Sure?' })
  whileApplying = async () => { whileApplying = null; assert.strictEqual((await post(ASKER, `/${raced}/withdraw`)).status, 200) }
  assert.strictEqual((await post(OTHER_REVIEWER, `/${raced}/approve`, { version: rowOf(raced).updated_at })).status, 200)
  assert.deepStrictEqual([rowOf(raced).status, rowOf(raced).reviewed_by, rowOf(raced).reject_reason], ['approved', OTHER_REVIEWER.id, null])
  console.log('PASS a withdraw that crosses an approve leaves the row saying what happened')
}

main().catch((error) => { console.error(error); process.exit(1) })
