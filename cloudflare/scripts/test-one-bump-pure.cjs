// Stock-in lines that run together (Turso) raise each cache version once, after their last commit and before the answer
// (lib/cache.ts oneBump). Over the real Worker on the Turso stand-in and the D1 double, counting what KV is asked to write.
// MUTANT=<json of {"routes/stockInCommit.ts": text}> runs the same against other source.
// Run: node scripts/test-one-bump-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { bootBackendWorld } = require('./harness/db_backend_world.cjs')

const sources = process.env.MUTANT ? JSON.parse(fs.readFileSync(process.env.MUTANT, 'utf8')) : {}
const COMMIT = '/api/inventory/fast-stock-in/commit'
const KEY = 'v2:products'
const receive = (pid, id, over = {}) => ({ key: id, wire: 'receive', body: { product_id: pid, branch_id: 1, quantity: 3, unit_cost_usd: 2.5, supplier_name: 'Supplier 4', client_request_id: `bump-${id}-0000`, ...over } })

async function shop(backend, { refuseKv = false } = {}) {
  const world = await bootBackendWorld({ backend, sources })
  await world.send('GET', '/api/inventory/reasons')
  const writes = []
  const put = world.env.CACHE.put
  world.env.CACHE.put = async (key, value) => {
    if (key === KEY) {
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
  return { world, writes, products, send, stock }
}

async function together() {
  const { world, writes, products, send, stock } = await shop('turso')
  try {
    const ids = await products(24, 100)
    await send([receive((await products(1, 90))[0], 'warm')])
    writes.length = 0
    const before = Number(await world.env.CACHE.get(KEY))
    const movements = Number(world.data.prepare("SELECT COUNT(*) AS n FROM inventory_movements WHERE user_id=901").get().n)
    const was = await stock(ids[0])
    const read = async () => (await world.send('GET', `/api/products/search?ids=${ids[0]}`)).text
    const shownBefore = await read()
    const results = await send(ids.map((id, i) => receive(id, `a${i}`)))
    assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)))
    assert.equal(writes.length, 1, `24 lines, one write of the products version (${writes.length})`)
    assert.equal(writes[0].movements, movements + 24, 'raised after the last line was saved')
    assert.ok(writes[0].value > before, 'the version moved up')
    assert.equal(await stock(ids[0]), was + 3)
    assert.notEqual(await read(), shownBefore, 'the next read is not the old one')
    assert.equal(Number((await world.all("SELECT COUNT(*) AS n FROM cache_versions WHERE namespace='products'"))[0].n), 0, 'the version stays in KV')

    // A refused line in the group: the saved ones are announced, once.
    writes.length = 0
    const some = await products(3, 140)
    const mixed = await send([receive(some[0], 'b0'), receive(some[1], 'b1', { supplier_name: '' }), receive(some[2], 'b2')])
    assert.deepEqual(mixed.map((r) => r.ok), [true, false, true], JSON.stringify(mixed))
    assert.equal(writes.length, 1)

    // All refused: nothing to announce.
    writes.length = 0
    const none = await send(some.map((id, i) => receive(id, `c${i}`, { supplier_name: '' })))
    assert.ok(none.every((r) => !r.ok))
    assert.equal(writes.length, 0)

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
  const { world, writes, products, send } = await shop('d1')
  try {
    const results = await send((await products(3, 100)).map((id, i) => receive(id, `e${i}`)))
    assert.ok(results.every((r) => r.ok), JSON.stringify(results))
    assert.equal(writes.length, 3, 'D1: every line runs alone and raises alone')
    console.log('PASS d1: unchanged, one raise for each line')
  } finally {
    world.close()
  }
}

async function run() {
  await together()
  await kvRefused()
  await oneByOne()
}
run().catch((error) => { console.error(error); process.exitCode = 1 })
