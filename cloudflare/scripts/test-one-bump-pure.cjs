// Stock-in lines that run together (Turso) raise each cache version once, after their last commit and before the answer
// (lib/cache.ts oneBump), and tell open screens once more after the raise. Over the real Worker on the Turso stand-in and the D1
// double, counting what KV is asked to write.
// MUTANT=<json of {"routes/stockInCommit.ts": text}> or of {"lib/cache.ts": text} runs the same against other source.
// Run: node scripts/test-one-bump-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { bootBackendWorld } = require('./harness/db_backend_world.cjs')

const sources = process.env.MUTANT ? JSON.parse(fs.readFileSync(process.env.MUTANT, 'utf8')) : {}
const COMMIT = '/api/inventory/fast-stock-in/commit'
const KEY = 'v2:products'
const receive = (pid, id, over = {}) => ({ key: id, wire: 'receive', body: { product_id: pid, branch_id: 1, quantity: 3, unit_cost_usd: 2.5, supplier_name: 'Supplier 4', client_request_id: `bump-${id}-0000`, ...over } })

async function shop(backend, { refuseKv = false } = {}) {
  const world = await bootBackendWorld({ backend, sources })
  await world.send('GET', '/api/inventory/reasons')
  const writes = []
  // The raises and the messages to open screens about products, in the order they happen.
  const told = []
  world.env.BROADCAST_HUB.get = () => ({ fetch: async (url, init) => {
    const { channel, payload } = JSON.parse(init?.body || '{}')
    if (channel === 'products') told.push(payload.id === undefined ? 'all' : 'one')
    return new Response('{}')
  } })
  // A response cache that remembers, so a read on an unmoved version is answered with the old list.
  const stored = new Map()
  globalThis.caches = { default: { match: async (key) => stored.get(String(key.url ?? key))?.clone(), put: async (key, response) => { stored.set(String(key.url ?? key), response.clone()) } } }
  const put = world.env.CACHE.put
  world.env.CACHE.put = async (key, value) => {
    if (key === KEY) {
      told.push('raise')
      // What the database holds at the moment of the raise.
      writes.push({ value: Number(value), movements: Number(world.data.prepare("SELECT COUNT(*) AS n FROM inventory_movements WHERE user_id=901").get().n) })
      if (refuseKv) throw new Error('KV PUT failed: 429 Too Many Requests')
    }
    return put(key, value)
  }
  const products = async (count, skip) => (await world.all('SELECT id FROM products WHERE is_active=1 AND id>=1000 ORDER BY id LIMIT ? OFFSET ?', count, skip)).map((row) => row.id)
  const send = async (lines) => {
    const answer = await world.send('POST', COMMIT, { lines })
    assert.equal(answer.status, 200, answer.text.slice(0, 300))
    return answer.json.results
  }
  const stock = async (id) => Number((await world.all('SELECT stock_quantity AS n FROM products WHERE id=?', id))[0].n)
  return { world, writes, told, products, send, stock }
}

async function together() {
  const { world, writes, told, products, send, stock } = await shop('turso')
  try {
    // The first line's product has no stock, so the "in stock" list does not hold it until its line is saved. (A cached list keeps its
    // members; the figures on its rows are read live.)
    const empty = (await world.all('SELECT id FROM products WHERE is_active=1 AND id>=1000 AND COALESCE(stock_quantity,0)=0 ORDER BY id LIMIT 1'))[0].id
    const ids = [empty, ...(await products(23, 100)).filter((id) => id !== empty)]
    await send([receive((await products(1, 90))[0], 'warm')])
    writes.length = 0
    const before = Number(await world.env.CACHE.get(KEY))
    const movements = Number(world.data.prepare("SELECT COUNT(*) AS n FROM inventory_movements WHERE user_id=901").get().n)
    const was = await stock(ids[0])
    const inStock = async () => (await world.send('GET', `/api/products/search?ids=${ids[0]}&stockState=in_stock`)).json.items.map((item) => item.id)
    assert.deepEqual(await inStock(), [])
    told.length = 0
    const results = await send(ids.map((id, i) => receive(id, `a${i}`)))
    assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)))
    assert.deepEqual(await inStock(), [ids[0]], 'the next list is not the old one')
    assert.deepEqual(told.slice(-2), ['raise', 'all'], `the last message comes after the raise: ${told.slice(-4)}`)
    assert.equal(writes.length, 1, `24 lines, one write of the products version (${writes.length})`)
    assert.equal(writes[0].movements, movements + 24, 'raised after the last line was saved')
    assert.ok(writes[0].value > before, 'the version moved up')
    assert.equal(await stock(ids[0]), was + 3)
    assert.equal(Number((await world.all("SELECT COUNT(*) AS n FROM cache_versions WHERE namespace='products'"))[0].n), 0, 'the version stays in KV')

    // A refused line in the group: the saved ones are announced, once.
    writes.length = 0
    const some = await products(3, 140)
    const mixed = await send([receive(some[0], 'b0'), receive(some[1], 'b1', { supplier_name: '' }), receive(some[2], 'b2')])
    assert.deepEqual(mixed.map((r) => r.ok), [true, false, true], JSON.stringify(mixed))
    assert.equal(writes.length, 1)

    // All refused: nothing to announce.
    writes.length = 0
    told.length = 0
    const none = await send(some.map((id, i) => receive(id, `c${i}`, { supplier_name: '' })))
    assert.ok(none.every((r) => !r.ok))
    assert.equal(writes.length, 0)
    assert.deepEqual(told, [])

    // Two requests at once: each raises its own.
    writes.length = 0
    const two = await Promise.all([150, 160].map(async (skip, who) => send((await products(4, skip)).map((id, i) => receive(id, `d${who}${i}`)))))
    assert.ok(two.flat().every((r) => r.ok), JSON.stringify(two))
    assert.equal(writes.length, 2, 'one raise for each request')
    console.log('PASS turso: a group raises the products version once, after its last line')
  } finally {
    world.close()
  }
}

async function kvRefused() {
  const { world, writes, products, send } = await shop('turso', { refuseKv: true })
  try {
    const results = await send((await products(5, 100)).map((id, i) => receive(id, `k${i}`)))
    assert.ok(results.every((r) => r.ok), JSON.stringify(results))
    assert.equal(writes.length, 1)
    assert.equal(await world.env.CACHE.get(KEY), null)
    assert.equal(Number((await world.all("SELECT COUNT(*) AS n FROM cache_versions WHERE namespace='products'"))[0].n), 1, 'a refused write moves the version into the database')
    console.log('PASS turso: a refused KV write moves the version into the database, as before')
  } finally {
    world.close()
  }
}

async function oneByOne() {
  const { world, writes, told, products, send } = await shop('d1')
  try {
    const results = await send((await products(3, 100)).map((id, i) => receive(id, `e${i}`)))
    assert.ok(results.every((r) => r.ok), JSON.stringify(results))
    assert.equal(writes.length, 3, 'D1: every line runs alone and raises alone')
    assert.ok(!told.includes('all'), `D1: no extra message (${told})`)
    console.log('PASS d1: unchanged, one raise for each line')
  } finally {
    world.close()
  }
}

// The scope itself (lib/cache.ts alone): a line that throws still gets its raise, and work still running afterwards raises by itself.
async function scope() {
  const text = sources['lib/cache.ts'] ?? fs.readFileSync(path.join(__dirname, '../src/lib/cache.ts'), 'utf8')
  const stubs = { './quotaGuard': { consumeQuota: async () => ({ zone: 'ok' }) }, './db': {}, './cacheKey': {} }
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)((id) => stubs[id] ?? require(id), mod, mod.exports)
  const writes = []
  const env = { CACHE: { get: async () => '1', put: async (key) => { writes.push(key) }, delete: async () => {} } }
  const { oneBump, bumpVersions } = mod.exports
  await assert.rejects(oneBump(env, async () => { await bumpVersions(env, ['products']); throw new Error('a line failed') }), /a line failed/)
  assert.deepEqual(writes, [KEY], 'raised although the run threw')
  let late
  await oneBump(env, async () => { late = new Promise((resolve) => setTimeout(resolve, 5)).then(() => bumpVersions(env, ['products'])) })
  await late
  assert.deepEqual(writes, [KEY, KEY], 'work that ends after the run raises by itself')
  console.log('PASS the scope raises after a throw and closes')
}

async function run() {
  await scope()
  await together()
  await kvRefused()
  await oneByOne()
}
run().catch((error) => { console.error(error); process.exitCode = 1 })
