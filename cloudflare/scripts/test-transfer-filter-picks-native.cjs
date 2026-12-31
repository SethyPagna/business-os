'use strict'
// GET /api/transfers takes one or several sending and receiving branches (6.0.3990): REAL routes/compat.ts over the full migration chain.
//
// Run (from cloudflare/): node scripts/test-transfer-filter-picks-native.cjs
const assert = require('node:assert/strict')
const { createFeesWorld } = require('./harness/fees_world.cjs')

let passed = 0
let failed = 0
async function check(name, run) {
  try { await run(); passed += 1; console.log(`PASS ${name}`) }
  catch (error) { failed += 1; console.log(`FAIL ${name}\n${error.stack || error}`) }
}

const statements = []
const admin = { id: 1, username: 'admin', role_code: 'admin', permissions: '{}', is_active: 1 }
const w = createFeesWorld({ overrides: { '../lib/auth': { requireAuth: async (c, next) => { c.set('user', admin); await next() } } } })
const prepare = w.sql.prepare.bind(w.sql)
w.sql.prepare = (text) => { statements.push(text); return prepare(text) }
const app = w.load('routes/compat.ts').default

// three routes between branches 901, 902, 903; ids follow time so the newest comes first
const rows = [[1, 901, 902], [2, 902, 903], [3, 903, 901], [4, 901, 903], [5, 902, 901], [6, 903, 902], [7, 901, 902]]
for (const [id, from, to] of rows) {
  prepare('INSERT INTO stock_transfers (id, from_branch_id, to_branch_id, product_name, quantity, created_at) VALUES (?, ?, ?, ?, 1, ?)')
    .run(900000 + id, from, to, `p${id}`, `2026-12-0${id} 05:00:00`)
}

async function get(query) {
  const response = await app.request(`/transfers?${query}`, {}, {}, { waitUntil() {}, passThroughOnException() {} })
  return { status: response.status, json: await response.json() }
}
const enc = (list) => encodeURIComponent(JSON.stringify(list))
const page = async (query) => {
  const { status, json } = await get(`page=1&pageSize=50&${query}`)
  assert.equal(status, 200, JSON.stringify(json))
  assert.equal(json.total, json.items.length, `the count of the page equals its rows: ${query}`)
  return json.items.map((row) => Number(row.id) - 900000)
}

;(async () => {
  await check('one branch answers as before; several answer the union', async () => {
    assert.deepEqual(await page('fromBranchId=901'), [7, 4, 1])
    assert.deepEqual(await page('from_branch_id=901'), [7, 4, 1])
    assert.deepEqual(await page('fromBranchId=901,903'), [7, 6, 4, 3, 1])
    assert.deepEqual(await page(`toBranchId=${enc([902, 903])}`), [7, 6, 4, 2, 1])
    assert.deepEqual(await page(''), [7, 6, 5, 4, 3, 2, 1])
  })
  await check('both sides together', async () => {
    assert.deepEqual(await page('fromBranchId=901,902&toBranchId=902,903'), [7, 4, 2, 1])
    assert.deepEqual(await page('fromBranchId=901&toBranchId=903'), [4])
  })
  await check('the older bare-array shape takes several too', async () => {
    const { status, json } = await get('fromBranchId=902,903')
    assert.equal(status, 200)
    assert.deepEqual(json.map((row) => Number(row.id) - 900000), [6, 5, 3, 2])
  })
  await check('an unknown or blank choice never widens to all', async () => {
    for (const query of ['fromBranchId=foo', 'toBranchId=foo,bar', 'fromBranchId=%2C', 'fromBranchId=[]', 'fromBranchId=999', 'fromBranchId=901&toBranchId=foo']) {
      assert.deepEqual(await page(query), [], query)
    }
    assert.deepEqual(await page('fromBranchId=901,foo'), [7, 4, 1], 'the readable choice still counts')
  })
  await check('more than 50 choices is a 400; 50 on each side is accepted', async () => {
    const many = Array.from({ length: 51 }, (_, i) => 901 + i)
    for (const side of ['fromBranchId', 'toBranchId']) assert.equal((await get(`${side}=${many.join(',')}`)).status, 400, side)
    assert.equal((await page(`fromBranchId=${many.slice(0, 50).join(',')}&toBranchId=${many.slice(0, 50).join(',')}`)).length, 7)
  })
  await check('one choice keeps the equality; several are one bound value on the same column', async () => {
    statements.length = 0
    await page('fromBranchId=901&toBranchId=902')
    assert.ok(statements.some((text) => text.includes('st.from_branch_id = @fromBranchId') && text.includes('st.to_branch_id = @toBranchId')), statements.join('\n'))
    statements.length = 0
    await page('fromBranchId=901,902&toBranchId=902,903')
    const plan = (sql) => prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ fromBranchId: '[901,902]', toBranchId: '[902,903]', pageSize: 20, offset: 0 }).map((row) => row.detail).join(' | ')
    const walk = plan(statements.find((text) => text.includes('LIMIT @pageSize')))
    assert.match(walk, /idx_stock_transfers_created/, walk)
    assert.doesNotMatch(walk, /TEMP B-TREE FOR ORDER BY/, walk)
    assert.ok(statements.some((text) => /st\.from_branch_id IN \(SELECT value FROM json_each\(@fromBranchId\)\)/.test(text)), statements.join('\n'))
  })
  console.log(`\n${passed} passed, ${failed} failed.`)
  process.exit(failed ? 1 : 0)
})()
