// searchFallback only labels a typed product search for the request metrics. Over the real Worker and node:sqlite
// (scripts/harness/db_backend_world.cjs), with a Cache API that keeps what it is given.
//
// Checks, and the wrong implementation each rejects:
//  1. Requests that differ only in the label share one page cache entry and get the same body (label in the server key).
//  2. A client without the label and one with it run the same SQL on D1 and get the same answer (label changing the search).
//  3. Each request is still counted under its own label, a cache hit too (label dropped from the metrics with the key).
//  4. An image-only reader's labelled search is answered like the unlabelled one (the label refused as an unknown filter).
// Run: node scripts/test-search-fallback-label-pure.cjs
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { bootBackendWorld } = require('./harness/db_backend_world.cjs')

const SEARCH = '/api/products/search?page=1&pageSize=20&sort=name_asc&query=cream'
const scrub = (text) => String(text).replace(/\d{4}-\d\d-\d\d[T ][\d:.]+Z?/g, 'T')

async function boot() {
  const world = await bootBackendWorld({ backend: 'd1' })
  const entries = new Map()
  const puts = []
  globalThis.caches = {
    default: {
      match: async (request) => entries.get(request.url)?.clone(),
      put: async (request, response) => { puts.push(request.url); entries.set(request.url, response.clone()) },
      delete: async (request) => entries.delete(request.url),
    },
    open: globalThis.caches.open,
  }
  const points = []
  world.env.Business_OS_Analytics = { writeDataPoint: (point) => points.push(point) }
  // A page is only stored when the database has its data epoch.
  await world.db.prepare("INSERT OR REPLACE INTO system_flags(key, value) VALUES('data_epoch', ?)").bind('a'.repeat(32)).run()
  await world.restart()
  return { world, puts, points }
}

const shapes = (points) => points.map((point) => point.blobs.map(String).find((blob) => blob.startsWith('shape='))).filter(Boolean).map((blob) => blob.split(';')[0])

async function oneEntryAndCounts() {
  const realRandom = Math.random
  Math.random = () => 0 // every cache hit is sampled; the Worker takes Math.random when it is loaded
  const { world, puts, points } = await boot()
  try {
    const bodies = []
    const stored = []
    for (const label of ['&searchFallback=unready', '&searchFallback=empty', '']) {
      const before = puts.length
      const answer = await world.send('GET', SEARCH + label)
      assert.equal(answer.status, 200, answer.text.slice(0, 200))
      bodies.push(scrub(answer.text))
      stored.push(puts.length - before)
    }
    assert.ok(JSON.parse(bodies[0]).items.length > 0, 'control: the search finds rows')
    assert.ok(stored[0] > 0, 'control: the first request stores its page')
    assert.deepEqual(stored.slice(1), [0, 0], 'the other two find the entry the first one stored')
    assert.deepEqual([bodies[1], bodies[2]], [bodies[0], bodies[0]], 'one body for all three')
    assert.deepEqual(shapes(points), ['shape=text_unready', 'shape=text_empty', 'shape=text'], 'each request is counted once, under its own label')
  } finally {
    Math.random = realRandom
    world.close()
  }
}

async function sameSqlWithAndWithoutLabel() {
  const runs = []
  for (const label of ['', '&searchFallback=unready', '&searchFallback=empty']) {
    const { world } = await boot()
    try {
      world.log.length = 0
      const answer = await world.send('GET', SEARCH + label)
      assert.equal(answer.status, 200)
      // Whole entries: text, bound values and batch boundaries, so the rows read on the same data are the same too.
      runs.push({ body: scrub(answer.text), calls: scrub(JSON.stringify(world.log)) })
    } finally {
      world.close()
    }
  }
  assert.ok(runs[0].calls.length > 100, 'control: the database calls were recorded')
  for (const run of runs.slice(1)) assert.deepEqual(run, runs[0])
}

async function imageOnlyReader() {
  const { world } = await boot()
  try {
    await world.db.prepare("INSERT INTO roles(id,name,code,permissions,is_system) VALUES(902,'Pictures','pictures','{\"products_image_only\":true}',0)").run()
    await world.db.prepare("INSERT INTO users(id,username,name,password,role_id,permissions,is_active,organization_id,must_change_password) VALUES(902,'pictures','Pictures','x',902,'{}',1,?,0)").bind(world.orgId).run()
    await world.db.prepare("INSERT INTO user_sessions (user_id, token_hash, device_name, device_tz, expires_at, last_seen_at) VALUES (902, ?, 'Test Device', 'Asia/Phnom_Penh', '2099-01-01T00:00:00.000Z', datetime('now'))")
      .bind(crypto.createHash('sha256').update('tok-pictures').digest('hex')).run()
    const cookie = 'bos_session=tok-pictures'
    const plain = await world.send('GET', SEARCH.replace('&sort=name_asc', ''), undefined, { cookie })
    assert.equal(plain.status, 200, plain.text.slice(0, 200))
    assert.equal(plain.json.facets !== undefined, true, 'control: this is the image-only answer')
    const labelled = await world.send('GET', `${SEARCH.replace('&sort=name_asc', '')}&searchFallback=unready`, undefined, { cookie })
    assert.equal(labelled.status, 200, labelled.text.slice(0, 200))
    assert.equal(scrub(labelled.text), scrub(plain.text))
    const refused = await world.send('GET', `${SEARCH}&somethingElse=1`, undefined, { cookie })
    assert.equal(refused.status, 400, 'control: an unknown filter is still refused')
  } finally {
    world.close()
  }
}

async function main() {
  const checks = [
    ['one cache entry and one count per request', oneEntryAndCounts],
    ['same SQL and answer with and without the label', sameSqlWithAndWithoutLabel],
    ['an image-only reader may send the label', imageOnlyReader],
  ]
  let failed = 0
  for (const [name, check] of checks) {
    try { await check(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}: ${error.message}`) }
  }
  if (failed) process.exitCode = 1
  else console.log('\nall checks passed')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
