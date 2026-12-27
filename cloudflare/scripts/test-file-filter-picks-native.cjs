'use strict'
// GET /api/files takes several media types at once, on the REAL routes/files.ts over the full migration chain (6.0.3912).
//
// Run (from cloudflare/): node scripts/test-file-filter-picks-native.cjs
const assert = require('node:assert/strict')
const { createFeesWorld } = require('./harness/fees_world.cjs')

let passed = 0
let failed = 0
async function check(name, run) {
  try { await run(); passed += 1; console.log(`PASS ${name}`) }
  catch (error) { failed += 1; console.log(`FAIL ${name}\n${error.stack || error}`) }
}

;(async () => {
  const w = createFeesWorld({ overrides: { '../lib/auth': { requireAuth: async (c, next) => { c.set('user', { id: 1, role_code: 'admin', permissions: '{}' }); return next() } } } })
  const { Hono } = require('hono')
  const app = new Hono()
  app.route('/api/files', w.load('routes/files.ts').default)
  w.sql.exec('DELETE FROM file_assets')
  const add = w.sql.prepare('INSERT INTO file_assets (id, original_name, stored_name, public_path, media_type, byte_size) VALUES (?, ?, ?, ?, ?, 1)')
  ;['image', 'video', 'document', 'file', null].forEach((type, i) => add.run(i + 1, `f${i + 1}`, `s${i + 1}`, `/uploads/s${i + 1}`, type))
  const sent = []
  const prepare = w.raw.prepare.bind(w.raw)
  w.raw.prepare = (sql) => { sent.push(sql); return prepare(sql) }
  const get = async (qs) => {
    const response = await app.request(`/api/files?pageSize=50&${qs}`, {}, {}, { waitUntil: (p) => p, passThroughOnException() {} })
    return { status: response.status, json: await response.json() }
  }
  const ids = async (qs) => {
    const r = await get(qs)
    assert.equal(r.status, 200, `${qs}: ${JSON.stringify(r.json)}`)
    assert.equal(r.json.total ?? r.json.items.length, r.json.items.length, qs)
    return r.json.items.map((item) => item.id).sort()
  }

  await check('several media types answer the union, as a comma list and as a JSON list', async () => {
    assert.deepEqual(await ids('mediaType=image,video'), [1, 2])
    assert.deepEqual(await ids(`mediaType=${encodeURIComponent(JSON.stringify(['Video', 'document']))}`), [2, 3])
    assert.deepEqual(await ids('mediaType=all,image'), [1])
  })
  await check('one choice as before; all, nothing and every type are no filter, rows without a type included', async () => {
    assert.deepEqual(await ids('mediaType=image'), [1])
    assert.ok(sent.some((sql) => /WHERE media_type = @mediaType/.test(sql)), 'one choice keeps the equality')
    for (const qs of ['mediaType=all', '', 'mediaType=image,video,document,file']) assert.deepEqual(await ids(qs), [1, 2, 3, 4, 5], qs)
  })
  await check('an unknown type anywhere is still a 400; more than 50 choices too', async () => {
    for (const qs of ['mediaType=audio', 'mediaType=image,audio', 'mediaType=,']) assert.equal((await get(qs)).status, 400, qs)
    const r = await get(`mediaType=${Array.from({ length: 51 }, (_, i) => `x${i}`).join(',')}`)
    assert.equal(r.status, 400)
    assert.match(r.json.error, /at most 50/)
  })

  console.log(`\n${passed} passed, ${failed} failed.`)
  if (failed) process.exit(1)
})().catch((error) => { console.error(error); process.exit(1) })
