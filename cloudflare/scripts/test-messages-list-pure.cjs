// The reads behind Notes > Messages (routes/reviewQueue.ts, lib/pendingActions.ts): 30 rows a page newest first, "For me"
// (open, not asked by me, still in time) and its count, "Mine" scoped to the session, and no read that sorts the table.
//
// Run (from cloudflare/): node scripts/test-messages-list-pure.cjs

const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const db = openDb(loadAll())
const statements = []
const dbForLib = {
  prepare(sql) {
    const stmt = db.prepare(sql)
    const note = (params) => statements.push({ sql, params })
    return {
      get: async (params) => { note(params); return stmt.get(params) },
      all: async (params) => { note(params); return stmt.all(params) ?? [] },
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

const lib = load('lib/pendingActions.ts', { './db': { getDb: () => dbForLib } })
const holds = (user, key) => user.review === 'full' && key === 'review'
const route = load('routes/reviewQueue.ts', {
  '../lib/pendingActions': lib,
  '../lib/discountApproval': { reviewRowShown: (row) => row, canApproveDiscount: (user) => user.review === 'full' && user.seesCost !== false },
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', c.env.user); await next() } },
  '../lib/permissions': { hasPermission: holds, getPermissionTier: (user, key) => key === 'review' ? user.review : 'full', getActionTier: () => 'full' },
  '../lib/acquisitionCostAccess': { acquisitionCostResponses: async (_c, next) => next(), canViewAcquisitionCosts: (user) => user.seesCost !== false, hasAcquisitionCostInput: () => false },
}).default

const REVIEWER = { id: 1, review: 'full' }
const REVIEWER_WITHOUT_COST = { id: 4, review: 'full', seesCost: false }
const VIEWER = { id: 3, review: 'view' }
const CASHIER = { id: 2, review: 'none' }
const call = async (user, url) => {
  const response = await route.request(url, {}, { user })
  return { status: response.status, body: await response.json() }
}

const insert = db.prepare(`INSERT INTO pending_actions (section, action_type, entity_type, entity_id, payload_json, status, requested_by, requested_by_name, created_at)
  VALUES (@section, @action_type, @entity_type, 1, @payload, @status, @by, 'x', datetime('now', @age))`)
const add = (by, { status = 'open', section = 'products', action = 'update', entity = 'product', age = '-1 minutes', payload = '{}' } = {}) =>
  Number(insert.run({ section, action_type: action, entity_type: entity, status, by, age, payload }).meta.last_row_id)

async function main() {
  for (let i = 0; i < 35; i++) add(2)
  const own = add(1)
  const answered = add(2, { status: 'approved' })
  const expired = add(2, { section: 'pos', action: 'discount', entity: 'sale', age: '-61 minutes' })
  const fresh = add(2, { section: 'pos', action: 'discount', entity: 'sale', age: '-59 minutes' })

  const discountTo = (to) => add(2, { section: 'pos', action: 'discount', entity: 'sale', age: '-2 minutes', payload: JSON.stringify({ send_to: to }) })
  const toOther = discountTo(9), toMe = discountTo(1), toAll = discountTo(null), odd = add(2, { payload: 'not json' })

  const first = await call(REVIEWER, '/?status=all&page=1')
  assert.strictEqual(first.body.data.length, 30)
  assert.strictEqual(first.body.has_more, true)
  assert.strictEqual(first.body.data[0].id, odd, 'newest first')
  const second = await call(REVIEWER, '/?status=all&page=2')
  assert.strictEqual(second.body.data.length, 13)
  assert.strictEqual(second.body.has_more, false)
  console.log('PASS all, 30 a page, newest first')

  const forMe = await call(REVIEWER, '/?scope=for_me&page=1')
  const forMe2 = await call(REVIEWER, '/?scope=for_me&page=2')
  const ids = [...forMe.body.data, ...forMe2.body.data].map((row) => row.id)
  assert.strictEqual(ids.length, 39)
  for (const gone of [own, answered, expired, toOther]) assert.ok(!ids.includes(gone), `${gone} does not wait for me`)
  for (const here of [fresh, toMe, toAll, odd]) assert.ok(ids.includes(here), `${here} waits for me`)
  assert.deepStrictEqual((await call(REVIEWER, '/waiting-count')).body, { success: true, count: 39, returned: 0 })
  console.log('PASS for me and its count leave out my own, the answered, the run-out and a discount sent to somebody else')

  assert.strictEqual((await call(VIEWER, '/?scope=for_me&page=1')).body.data.length, 0)
  assert.strictEqual((await call(VIEWER, '/waiting-count')).body.count, 0)
  assert.strictEqual((await call(VIEWER, '/?status=all&page=1')).body.data.length, 30)
  assert.strictEqual((await call(CASHIER, '/?status=all&page=1')).status, 403)
  assert.strictEqual((await call(CASHIER, '/?scope=for_me&page=1')).status, 403)
  assert.deepStrictEqual((await call(CASHIER, '/waiting-count')).body, { success: true, count: 0, returned: 0 }, 'nobody else\'s requests are counted without the review right')
  console.log('PASS nobody is shown or counted more than the review right allows')

  const mine = await call(VIEWER, '/mine?page=1')
  assert.deepStrictEqual(mine.body.data, [])
  const cashiers = await call(CASHIER, '/mine?page=1')
  assert.strictEqual(cashiers.body.data.length, 30)
  assert.strictEqual(cashiers.body.has_more, true)
  assert.ok(cashiers.body.data.every((row) => row.requested_by === 2))
  assert.strictEqual((await call(CASHIER, '/mine')).body.data.length, 42, 'without a page number the list is whole, as before')
  console.log('PASS mine is the session own, paged only when asked')

  const waiting = async (user) => (await call(user, '/waiting-count')).body.count
  const before = [await waiting(REVIEWER), await waiting(REVIEWER_WITHOUT_COST)]
  const mark = (payload) => add(2, { action: 'conflict_mark', payload })
  const costMarks = [mark('{"mark":"zero_cost_confirmed"}'), mark('not json')], otherMark = mark('{"mark":"no_barcode"}')
  assert.deepStrictEqual([await waiting(REVIEWER), await waiting(REVIEWER_WITHOUT_COST)], [before[0] + 3, before[1] + 1], 'a cost question is not counted for a reviewer who may not see cost')
  for (const url of ['/?scope=for_me&page=1', '/?status=all&page=1']) {
    const ids = async (user) => (await call(user, url)).body.data.map((row) => row.id)
    const seen = await ids(REVIEWER), without = await ids(REVIEWER_WITHOUT_COST)
    assert.ok([...costMarks, otherMark].every((id) => seen.includes(id)), url)
    assert.ok(without.includes(otherMark) && costMarks.every((id) => !without.includes(id)), url)
  }
  for (const id of costMarks) assert.strictEqual((await call(REVIEWER_WITHOUT_COST, `/${id}`)).status, 404)
  console.log('PASS a cost question is neither listed, counted nor opened without the right to see cost')

  const forMeOf = async (user) => {
    const ids = []
    for (let page = 1; ; page++) { const { body } = await call(user, `/?scope=for_me&page=${page}`); ids.push(...body.data.map((row) => row.id)); if (!body.has_more) return ids }
  }
  const answerable = await forMeOf(REVIEWER), restricted = await forMeOf(REVIEWER_WITHOUT_COST)
  for (const id of [fresh, toAll]) assert.ok(answerable.includes(id) && !restricted.includes(id), `${id}: a discount waits only for a person who may answer it`)
  assert.deepStrictEqual([await waiting(REVIEWER), await waiting(REVIEWER_WITHOUT_COST)], [answerable.length, restricted.length], 'the number is the length of the list')
  console.log('PASS a discount waits, and is counted, only for a person who may answer it')

  statements.length = 0
  await call(REVIEWER, '/?status=all&page=1')
  await call(REVIEWER, '/?scope=for_me&page=1')
  await call(REVIEWER, '/waiting-count')
  await call(CASHIER, '/mine?page=1')
  const plans = statements.map(({ sql }) => db.prepare(`EXPLAIN QUERY PLAN ${sql.replace(/@\w+/g, '1')}`).all().map((row) => row.detail).join(' | '))
  for (const plan of plans) assert.ok(!/TEMP B-TREE/.test(plan), `no sort: ${plan}`)
  for (const plan of plans.slice(1, 3)) assert.match(plan, /idx_pending_actions_status/)
  assert.match(plans[3], /idx_pending_actions_requested_by/)
  console.log('PASS each read walks an index or the key, without sorting', plans)
}
main().catch((error) => { console.error(error); process.exit(1) })
