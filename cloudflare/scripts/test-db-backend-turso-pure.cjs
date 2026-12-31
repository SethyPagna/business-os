// With Turso selected, nothing reaches the D1 binding (scripts/harness/db_backend_world.cjs: env.DB is poisoned, the fake
// Hrana server answers the global fetch over the same seeded data).
//
// Checks, and the wrong implementation each rejects:
//  1. The route set, the queue consumer, a cron tick and the upload Durable Object finish through Turso; the D1 binding is never
//     used. Control: with the Durable Object's fix reverted it is.
//  2. A lost answer to a committed stock write never saves it twice: the adjust says "retry the same line" and the retry finds it;
//     the sale is answered with the one saved sale.
//  3. Unusable settings refuse fetch, queue and cron with a 503 and never touch D1 or the network.
//  4. No response, console line or error report carries the token, the address, the Authorization header or a bound value.
// Run: node scripts/test-db-backend-turso-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { bootBackendWorld, ROOT, ORIGIN, TURSO } = require('./harness/db_backend_world.cjs')
const { routeSet, backupRestore } = require('./harness/db_backend_routes.cjs')
const { writeShapes, resetSequence } = require('./read-budget/writes.cjs')

const source = (rel) => fs.readFileSync(path.join(ROOT, 'src', rel), 'utf8').replace(/\r\n/g, '\n')
const mutate = (rel, from, to) => {
  const text = source(rel)
  assert.equal(text.split(from).length, 2, `mutant anchor in ${rel}: ${from}`)
  return { [rel]: text.replace(from, () => to) }
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

async function durableUpload(world) {
  const upload = world.durableUpload()
  const call = (route, init = {}) => upload.fetch(new Request(`https://upload.test${route}`, { method: 'POST', ...init, headers: { 'x-upload-owner': '901', ...init.headers } }))
  const sha256 = require('node:crypto').createHash('sha256').update(PNG).digest('hex')
  const init = await call('/init', { body: JSON.stringify({ uploadId: 'proof-1', size: PNG.length, chunkCount: 1, sha256, fileName: 'proof.png', mime: 'image/png' }) })
  assert.ok(init.ok, `init ${init.status} ${await init.clone().text()}`)
  const chunk = await call('/chunk', { body: JSON.stringify({ chunk_index: 0, chunk_sha256: sha256, chunk: PNG.toString('base64') }) })
  assert.ok(chunk.ok, `chunk ${chunk.status} ${await chunk.clone().text()}`)
  return call('/complete')
}

async function entryPoints(sources) {
  const world = await bootBackendWorld({ backend: 'turso', sources })
  try {
    const answers = await routeSet(world)
    const doctor = await world.send('GET', '/api/system/integration-doctor')
    assert.ok(doctor.status === 200 && doctor.text.includes('The database is reachable.') && !doctor.text.includes('D1'), `the integration check names no other database: ${doctor.status} ${doctor.text.slice(0, 300)}`)
    const before = world.server.stats.pipelines
    await world.cron('*/5 * * * *')
    assert.ok(world.server.stats.pipelines > before, 'the cron tick read Turso')
    const beforeUpload = world.server.stats.pipelines
    let uploaded
    try { uploaded = await durableUpload(world) } catch (error) { uploaded = { ok: false, error } }
    const assets = await world.all("SELECT COUNT(*) AS n FROM file_assets WHERE source = 'offline_sync'")
    return { answers, poisoned: world.poisonedUses.length, pipelines: world.server.stats.pipelines, uploadPipelines: world.server.stats.pipelines - beforeUpload, uploaded: uploaded.ok, assets: assets[0].n, errors: world.errors }
  } finally {
    world.close()
  }
}

/** Runs one of the read-budget write shapes, loses the answer of its stock batch after it committed, and hands back the measured request. */
async function withLostAnswer(world, id) {
  const shape = writeShapes().find((s) => s.id === id)
  const prepared = await shape.prepare(world)
  const realFetch = globalThis.fetch
  let dropped = 0
  globalThis.fetch = async (url, init) => {
    if (dropped === 0 && String(init?.body).includes('stock_transaction_permit')) {
      dropped += 1
      world.server.next({ drop: 'after' })
    }
    return realFetch(url, init)
  }
  let sent
  try {
    const out = await shape.run(world, async (method, url, body) => { sent = { method, url, body }; sent.answer = await world.send(method, url, body); return sent.answer }, prepared)
    sent.answer = out || sent.answer
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(dropped, 1, `${id}: one stock batch lost its answer`)
  return sent
}

async function lostAnswer() {
  const world = await bootBackendWorld({ backend: 'turso' })
  const real = console.error
  console.error = () => {}
  try {
    resetSequence()
    const count = async (sql, ...bind) => (await world.all(sql, ...bind))[0].n

    const adjust = await withLostAnswer(world, 'w-adjust')
    assert.equal(adjust.answer.status, 503, adjust.answer.text.slice(0, 300))
    assert.equal(adjust.answer.json.code, 'stock_request_outcome_unknown')
    assert.match(adjust.answer.json.error, /Retry the same line/)
    const movements = () => count('SELECT COUNT(*) AS n FROM inventory_movements WHERE product_id = ?', adjust.body.productId)
    const after = await movements()
    const again = await world.send(adjust.method, adjust.url, adjust.body)
    assert.equal(again.status, 200, again.text.slice(0, 300))
    assert.equal(await movements(), after, 'the same request did not move the stock twice')

    const sale = await withLostAnswer(world, 'w-sale-3-lines')
    assert.equal(sale.answer.status, 200, sale.answer.text.slice(0, 300))
    assert.equal(sale.answer.json.duplicate, true, 'the till is given the saved sale, not a second one')
    assert.equal(await count('SELECT COUNT(*) AS n FROM sales WHERE client_request_id = ?', sale.body.client_request_id), 1)
  } finally {
    console.error = real
    world.close()
  }
}

const UNUSABLE = [
  ['no token', { DB_BACKEND: 'libsql', TURSO_AUTH_TOKEN: undefined }],
  ['a blank token', { DB_BACKEND: 'libsql', TURSO_AUTH_TOKEN: '  ' }],
  ['no address', { DB_BACKEND: 'libsql', TURSO_DB_URL: '' }],
  ['a foreign address', { DB_BACKEND: 'libsql', TURSO_DB_URL: 'https://turso.example.com' }],
  ['a plain http address', { DB_BACKEND: 'libsql', TURSO_DB_URL: 'http://fake-database-fake-org.turso.io' }],
  ['a misspelled backend', { DB_BACKEND: 'libSQL' }],
  ['the word d1', { DB_BACKEND: 'd1' }],
  ['a token with a line break', { DB_BACKEND: 'libsql', TURSO_AUTH_TOKEN: 'fake-hrana\ntoken' }],
  ['a token with its scheme', { DB_BACKEND: 'libsql', TURSO_AUTH_TOKEN: 'Bearer fake-hrana-token' }],
  ['a quoted token', { DB_BACKEND: 'libsql', TURSO_AUTH_TOKEN: '"fake-hrana-token"' }],
  ['an address with the pipeline path', { DB_BACKEND: 'libsql', TURSO_DB_URL: 'libsql://fake-database-fake-org.turso.io/v2/pipeline' }],
  ['an address with a port', { DB_BACKEND: 'libsql', TURSO_DB_URL: 'libsql://fake-database-fake-org.turso.io:8080' }],
]

/** F7: every refused delivery counts against the queue's retry limit, so the wait grows: a corrected setting still finds the message. */
async function refusedQueueWaits(world) {
  const delays = []
  for (const attempts of [1, 2, 3, 4, 5]) {
    await world.worker.queue({ queue: 'business-os-import', messages: [{ attempts }, { attempts: 1 }], retryAll(options) { delays.push(options.delaySeconds) }, ackAll() {} }, world.env)
  }
  assert.deepEqual(delays, [600, 2400, 9600, 38400, 43200])
}

async function refusals() {
  for (const [label, change] of UNUSABLE) {
    const world = await bootBackendWorld({ backend: 'turso', seed: false }).catch((error) => { throw new Error(`boot: ${error.message}`) })
    try {
      world.env = { ...world.env, ...change } // a new version of the Worker has a new env
      const before = world.server.stats.pipelines
      for (const url of ['/api/settings', '/api/products/search?query=a', '/health', '/']) {
        const answer = await world.send('GET', url)
        assert.equal(answer.status, 503, `${label}: ${url}`)
        assert.equal(answer.json.code, 'database_backend_misconfigured')
        assert.ok(!answer.text.includes(TURSO.token) && !answer.text.includes('turso'))
      }
      let retried = 0
      await world.restart()
      await world.worker.queue({ queue: 'business-os-import', messages: [], retryAll() { retried += 1 }, ackAll() {} }, world.env)
      assert.equal(retried, 1, `${label}: the queue batch is retried, not consumed`)
      if (label === 'no token') await refusedQueueWaits(world)
      await world.cron('*/5 * * * *')
      const upload = await durableUpload(world).then((r) => r.status, () => 'threw')
      assert.notEqual(upload, 200, `${label}: the Durable Object writes nothing`)
      assert.equal(world.server.stats.pipelines, before, `${label}: nothing was sent`)
      assert.deepEqual(world.poisonedUses, [], `${label}: D1 was not used`)
    } finally {
      world.close()
    }
  }
}

/**
 * F13: D1 queues writers; here a second writer is answered "busy". The nearest proof without real Turso: another connection
 * holds the write lock for half a second while two, then ten, sales arrive. Each must be saved once.
 */
async function simultaneousSales() {
  for (const count of [2, 10]) {
    const world = await bootBackendWorld({ backend: 'turso' })
    const real = { error: console.error, warn: console.warn }
    console.error = console.warn = () => {}
    try {
      resetSequence()
      const shape = writeShapes().find((s) => s.id === 'w-sale-3-lines')
      const prepared = shape.prepare ? await shape.prepare(world) : undefined
      let sale
      await shape.run(world, async (method, url, body) => { sale = { method, url, body }; return { status: 200, json: {}, text: '' } }, prepared)
      const sales = () => world.all('SELECT COUNT(*) AS n FROM sales').then((rows) => rows[0].n)
      const before = await sales()
      const release = world.server.holdWriteLock()
      setTimeout(release, 500)
      const answers = await Promise.all(Array.from({ length: count }, (_, i) => world.send(sale.method, sale.url, { ...sale.body, client_request_id: `busy-${count}-${i}-0001` })))
      // Sales of the same stock may refuse each other ("nothing was recorded, try again"), as on D1; busy may not fail one.
      const saved = answers.filter((a) => a.status === 200).length
      assert.deepEqual(answers.filter((a) => a.status !== 200 && a.json?.code !== 'sale_stock_changed').map((a) => `${a.status} ${a.text.slice(0, 200)}`), [], `${count} sales while the database is busy`)
      assert.ok(saved >= 1, `${count} sales: at least one is saved`)
      assert.equal(await sales() - before, saved, `${count} sales: each saved one once, no refused one`)
    } finally {
      Object.assign(console, real)
      world.close()
    }
  }
}

const NAME = 'Planted Customer Marker-4471'
const LEAKS = [TURSO.token, 'fake-database-fake-org', `Bearer ${TURSO.token}`, NAME]

async function noLeak() {
  const world = await bootBackendWorld({ backend: 'turso', seed: false, env: { SENTRY_DSN: 'https://publickey@sentry.example.com/1' } })
  const lines = []
  const real = { log: console.log, warn: console.warn, error: console.error }
  const realFetch = globalThis.fetch
  try {
    const reports = []
    globalThis.fetch = async (url, init) => {
      if (String(url?.url ?? url).includes('sentry')) { reports.push(String(init?.body ?? (await url.text?.()))); return new Response('{}') }
      return realFetch(url, init)
    }
    for (const method of Object.keys(real)) console[method] = (...args) => { lines.push(args.map((a) => (a instanceof Error ? `${a.stack} ${JSON.stringify(a)}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')) }
    const echo = `SQLite error: cannot reach ${TURSO.url} with Bearer ${TURSO.token}`
    const answers = []
    for (let i = 0; i < 6; i += 1) {
      world.server.next({ echo })
      answers.push(await world.send('POST', '/api/customers', { name: NAME, phone: '012345678' }))
      answers.push(await world.send('GET', '/api/customers?search=' + encodeURIComponent(NAME)))
    }
    for (const fault of [{ drop: 'before' }, { status: 500, body: echo }, { status: 403, body: `blocked ${echo}` }]) {
      for (let i = 0; i < 4; i += 1) world.server.next(fault)
      answers.push(await world.send('GET', '/api/customers'))
    }
    Object.assign(console, real)
    assert.ok(answers.some((a) => a.status >= 500), 'the planted faults reached the requests')
    assert.ok(lines.some((line) => line.includes('[redacted]')), 'a server text reached the log, scrubbed')
    assert.ok(reports.length > 0, 'an error report was sent')
    const seen = [...answers.map((a) => a.text), ...lines, ...reports]
    for (const marker of LEAKS) assert.deepEqual(seen.filter((text) => text.includes(marker)).map((t) => t.slice(0, 400)).slice(0, 2), [], `leaked: ${marker.slice(0, 12)}`)
    assert.ok(LEAKS.some((marker) => `x ${TURSO.token} y`.includes(marker)), 'positive control')
  } finally {
    Object.assign(console, real)
    globalThis.fetch = realFetch
    world.close()
  }
}

const PLANTED = 'planted_internal_name'

/** Answers every request whose body matches `pattern` with a database error that names a column. */
function plantDatabaseError(world, pattern, message = `SQLite error: no such column: sales.${PLANTED}`) {
  const realFetch = globalThis.fetch
  let planted = 0
  globalThis.fetch = async (url, init) => {
    if (pattern.test(String(init?.body))) {
      planted += 1
      world.server.next({ echo: message, code: 'SQLITE_ERROR' })
    }
    return realFetch(url, init)
  }
  return () => {
    globalThis.fetch = realFetch
    return planted
  }
}

/** F3: no answer to a signed-in user carries database text, from a live failure or from one stored earlier. */
async function noDatabaseText() {
  const world = await bootBackendWorld({ backend: 'turso', seed: false })
  const real = console.error
  console.error = () => {}
  try {
    const answers = []
    const planted = async (pattern, method, url, body, message) => {
      const stop = plantDatabaseError(world, pattern, message)
      const answer = await world.send(method, url, body)
      assert.ok(stop() > 0, `${url}: the database error reached the request`)
      answers.push([url, answer])
      return answer
    }
    const bulk = { client_request_id: 'planted-bulk-1', target_status: 'completed', items: [{ id: 1, expected_status: 'awaiting_payment', expected_updated_at: null }] }
    await planted(/sale_bulk_operations/, 'POST', '/api/sales/bulk-status', bulk)
    await planted(/bulk_delete_jobs/, 'POST', '/api/suppliers/bulk-delete-jobs', { ids: [1], reason: 'proof' }, `UNIQUE constraint failed: customers.${PLANTED}`)

    const stored = `SQLite error: no such column: sales.${PLANTED}`
    await world.db.prepare("INSERT INTO action_history(scope, label, status, last_error, created_by_id) VALUES('global', 'Planted', 'undoable', ?, 901)").bind(stored).run()
    await world.db.prepare("INSERT INTO import_jobs(id, type, status, last_error) VALUES('planted-job', 'products', 'failed', ?)").bind(stored).run()
    await world.db.prepare("INSERT INTO import_job_errors(job_id, row_number, file_name, code, message) VALUES('planted-job', 2, 'a.csv', 'row_failed', ?)").bind(stored).run()
    for (const url of ['/api/action-history?all=1', '/api/import-jobs/planted-job', '/api/import-jobs/planted-job/errors.csv']) {
      const answer = await world.send('GET', url)
      assert.equal(answer.status, 200, `${url}: ${answer.text.slice(0, 200)}`)
      answers.push([url, answer])
    }
    for (const [url, answer] of answers) {
      assert.ok(!answer.text.includes(PLANTED) && !/SQLite|constraint failed|no such column/i.test(answer.text), `database text in the answer of ${url}: ${answer.text.slice(0, 300)}`)
    }
    assert.ok(answers.at(-1)[1].text.includes('row_failed'), 'the errors file still lists the row')
  } finally {
    console.error = real
    world.close()
  }
}

// Server wordings the filter has never been told about; the last one is invented here so no list of wordings can cover it.
const UNKNOWN_WORDINGS = [
  'SQL input error: table sales has no column named planted_x (at offset 25)',
  'SQL string could not be parsed: near planted_x',
  'Transaction timed-out planted_x',
  'foreign key mismatch - "sale_items" referencing "planted_x"',
  'misuse of aggregate: planted_x()',
  'view planted_x is circularly defined',
  'too many terms in compound SELECT planted_x',
  'planted_x may not be modified',
  'cannot start a transaction within a transaction planted_x',
  'the pager of planted_x gave up',
]

/** P2-1: a server text of any wording is withheld; a refusal the application wrote travels as it does on D1. */
async function noUnknownDatabaseText() {
  const real = console.error
  console.error = () => {}
  const refusals = async (world) => [
    await world.send('POST', '/api/customers', {}),
    await world.send('POST', '/api/sales', { items: [] }),
    await world.send('POST', '/api/auth/login', { username: 'nobody', password: 'x' }),
  ].map((answer) => `${answer.status} ${answer.text}`)
  try {
    const d1 = await bootBackendWorld({ backend: 'd1', seed: false })
    let onD1
    try { onD1 = await refusals(d1) } finally { d1.close() }
    const world = await bootBackendWorld({ backend: 'turso', seed: false })
    try {
      const shown = []
      for (const message of UNKNOWN_WORDINGS) {
        const stop = plantDatabaseError(world, /products/, message)
        const answer = await world.send('GET', '/api/runtime/catalog-integrity')
        assert.ok(stop() > 0, `the planted error reached the request: ${message}`)
        if (answer.text.includes('planted_x')) shown.push(message)
      }
      assert.deepEqual(shown, [], 'server texts that reached the signed-in user')
      assert.deepEqual(await refusals(world), onD1, "the application's own refusals are unchanged")
    } finally {
      world.close()
    }
  } finally {
    console.error = real
  }
}

/**
 * F4: the places a person waits on a write. Each loses the answer of the first write matching `write`, before the database
 * ran it, so the route's own re-read finds nothing: the worst case, because the write may still arrive.
 */
const LOST_ANSWER_PLACES = [
  { name: 'sale create', shape: 'w-sale-3-lines', write: /INSERT INTO sales\b/ },
  { name: 'sale cancel', shape: 'w-sale-cancel-3-lines', write: /UPDATE sales\b/ },
  { name: 'sale amendment', shape: 'w-sale-86-amend', write: /INSERT INTO sale_amendments\b|UPDATE sale_items\b/ },
  { name: 'customer return with stock', shape: 'w-return-3-lines', write: /INSERT INTO returns\b/ },
  { name: 'customer return without stock', shape: 'w-return-3-lines', write: /INSERT INTO returns\b/, body: (body) => ({ ...body, items: body.items.map((item) => ({ ...item, stock_action: 'none', return_to_stock: false })) }) },
  { name: 'customer create', shape: 'w-customer-create', write: /INSERT INTO customers\b/ },
  { name: 'expense create', shape: 'w-fee', write: /INSERT INTO fees\b/ },
  { name: 'product price edit', shape: 'w-product-price-edit', write: /UPDATE [\\"]*products[\\"]* SET/ },
  { name: 'stock adjust', shape: 'w-adjust', write: /stock_transaction_permit/ },
  { name: 'role create', method: 'POST', url: '/api/roles', body: () => ({ name: 'Planted role', permissions: {} }), write: /INSERT INTO roles\b/ },
]

async function lostAnswerEverywhere() {
  const real = { error: console.error, warn: console.warn }
  const wrong = []
  for (const place of LOST_ANSWER_PLACES) {
    const world = await bootBackendWorld({ backend: 'turso' })
    console.error = console.warn = () => {}
    const realFetch = globalThis.fetch
    try {
      resetSequence()
      const shape = place.shape && writeShapes().find((s) => s.id === place.shape)
      if (place.shape) assert.ok(shape, place.shape)
      const prepared = shape?.prepare ? await shape.prepare(world) : undefined
      let lost = 0
      globalThis.fetch = async (url, init) => {
        const body = String(init?.body)
        if (lost === 0 && place.write.test(body.replace(/\\[nrt]/g, ' ').replace(/\s+/g, ' '))) {
          lost += 1
          world.server.next({ drop: 'before' })
        }
        return realFetch(url, init)
      }
      let last
      const send = async (method, url, body) => (last = await world.send(method, url, place.body && body !== undefined ? place.body(body) : body))
      const answer = shape ? (await shape.run(world, send, prepared)) || last : await send(place.method, place.url, {})
      if (lost !== 1) wrong.push(`${place.name}: no write matched (${answer.status} ${answer.text.slice(0, 200)})`)
      else if (answer.status < 500 || !/outcome_unknown|unknown_outcome/.test(String(answer.json?.code)) || /nothing was saved|failed to record/i.test(answer.text)) wrong.push(`${place.name}: ${answer.status} ${answer.text.slice(0, 200)}`)
    } finally {
      globalThis.fetch = realFetch
      Object.assign(console, real)
      world.close()
    }
  }
  assert.deepEqual(wrong, [], 'a lost answer must be reported as unknown')
}

/** P2-4: audit() swallows its own error, so a lost audit row must be findable in the log, by request id, without customer data. */
async function lostAuditRowLeavesATrace() {
  const world = await bootBackendWorld({ backend: 'turso', seed: false })
  const realFetch = globalThis.fetch
  const real = { error: console.error, warn: console.warn, log: console.log }
  const lines = []
  try {
    let lost = 0
    globalThis.fetch = async (url, init) => {
      if (/INSERT INTO audit_logs/.test(String(init?.body))) {
        lost += 1
        world.server.next({ drop: 'before' })
      }
      return realFetch(url, init)
    }
    for (const method of Object.keys(real)) console[method] = (...args) => { lines.push(args.map(String).join(' ')) }
    const response = await world.request(new Request(`${ORIGIN}/api/suppliers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: ORIGIN, cookie: world.cookie, 'cf-ray': 'trace-ray-7788' },
      body: JSON.stringify({ name: NAME, phone: '012345678' }),
    }))
    Object.assign(console, real)
    assert.equal(response.status, 200, 'the request of the user does not fail')
    assert.equal(lost, 1, 'one audit row lost its answer')
    const traces = lines.filter((line) => line.includes('database_write_not_confirmed'))
    assert.equal(traces.length, 1, 'the lost audit row is logged once')
    assert.deepEqual(JSON.parse(traces[0]), { event: 'database_write_not_confirmed', request: 'trace-ray-7788', outcome: 'outcome_unknown', writes: ['insert audit_logs'] })
  } finally {
    Object.assign(console, real)
    globalThis.fetch = realFetch
    world.close()
  }
}

/**
 * P2-2: the first write arrives late. The first request matching `write` is held back and its answer lost; the page does what the
 * answer says (sends the same request again on "retry the same request"); then the held write reaches the database.
 */
async function lateFirstWrite({ shape: id, method, url, body, write, count }) {
  const world = await bootBackendWorld({ backend: 'turso' })
  const real = { error: console.error, warn: console.warn }
  const realFetch = globalThis.fetch
  console.error = console.warn = () => {}
  try {
    resetSequence()
    const shape = id && writeShapes().find((s) => s.id === id)
    const prepared = shape?.prepare ? await shape.prepare(world) : undefined
    let held = null
    globalThis.fetch = async (to, init) => {
      if (held === null && write.test(String(init?.body).replace(/\\[nrt]/g, ' ').replace(/\s+/g, ' '))) {
        held = [to, init]
        throw new TypeError('fetch failed')
      }
      return realFetch(to, init)
    }
    // Inside send, because a shape may undo its setup as soon as send returns.
    let first = null
    let toldToRetry = false
    const send = async (m, u, b) => {
      const answer = await world.send(m, u, b)
      if (held && !first) {
        first = answer
        toldToRetry = answer.json?.action === 'retry_same_request' || /Retry the same line/.test(answer.text)
        if (toldToRetry) await world.send(m, u, b)
        await realFetch(...held)
      }
      return answer
    }
    const payload = typeof body === 'function' ? await body(world) : body
    const counted = () => world.all(typeof count === 'function' ? count(payload) : count).then((rows) => Number(rows[0].n))
    const before = await counted()
    if (shape) await shape.run(world, send, prepared)
    else await send(method, url, payload)
    assert.ok(first, `${id || url}: a write was held back and the request answered`)
    return { first, toldToRetry, added: (await counted()) - before }
  } finally {
    globalThis.fetch = realFetch
    Object.assign(console, real)
    world.close()
  }
}

const rows = (table) => `SELECT COUNT(*) AS n FROM ${table}`
const twoStocked = async (world) => (await world.all('SELECT product_id FROM branch_stock WHERE branch_id = 1 AND quantity > 2 ORDER BY product_id LIMIT 2')).map((row) => row.product_id)
// Grows by one for each unit that left the source row.
const movedOut = (payload) => `SELECT -quantity AS n FROM branch_stock WHERE branch_id = 1 AND product_id = ${Number(payload.sourceProductId)}`

// Not on the list in lib/sql/lostAnswers.ts, so the page must not be told to send these again.
const NOT_RECOGNISED = [
  { name: 'new product', method: 'POST', url: '/api/products', body: { name: 'Late Product', branch_id: 1, stock_quantity: 2, client_request_id: 'late-product-0001' }, write: /stock_transaction_permit/, count: rows("products WHERE name = 'Late Product'") },
  { name: 'customer without a phone', method: 'POST', url: '/api/customers', body: { name: 'Late Customer', client_request_id: 'late-customer-0001' }, write: /INSERT INTO customers\b/, count: rows("customers WHERE name = 'Late Customer'") },
  { name: 'delivery contact', method: 'POST', url: '/api/delivery-contacts', body: { name: 'Late Driver', client_request_id: 'late-driver-0001' }, write: /INSERT INTO delivery_contacts\b/, count: rows("delivery_contacts WHERE name = 'Late Driver'") },
]
// Recognised inside the write itself: the retry is offered, and the late write saves nothing more.
const RECOGNISED = [
  { shape: 'w-sale-3-lines', write: /INSERT INTO sales\b/, count: rows('sales') },
  { shape: 'w-return-3-lines', write: /INSERT INTO returns\b/, count: rows('returns') },
  { shape: 'w-fee', write: /INSERT INTO fees\b/, count: rows('fees') },
  { shape: 'w-transfer-bulk-5-lines', write: /INSERT INTO transfer_operation_receipts\b/, count: rows('stock_transfers'), once: 5 },
  { shape: 'w-adjust', write: /stock_transaction_permit/, count: rows('inventory_movements') },
  { method: 'POST', url: '/api/inventory/move-row', body: async (world) => { const [a, b] = await twoStocked(world); return { sourceProductId: a, destinationProductId: b, branchId: 1, quantity: 1, reason: 'late', client_request_id: 'late-move-row-0001' } }, write: /stock_transaction_permit/, count: movedOut },
  { method: 'POST', url: '/api/products/variant', body: { name: 'Late Variant', branch_id: 1, stock_quantity: 2, client_request_id: 'late-variant-0001' }, write: /stock_transaction_permit/, count: rows("products WHERE name = 'Late Variant'") },
]

async function lateFirstWrites() {
  const wrong = []
  for (const place of NOT_RECOGNISED) {
    const { first, toldToRetry, added } = await lateFirstWrite(place)
    if (toldToRetry || added > 1 || !/outcome_unknown|unknown_outcome/.test(String(first.json?.code))) wrong.push(`${place.name}: told to retry ${toldToRetry}, ${added} rows, ${first.status} ${first.text.slice(0, 160)}`)
  }
  assert.deepEqual(wrong, [], 'P2-2: a write the server cannot recognise is never offered for retry')
  for (const place of RECOGNISED) {
    const { first, toldToRetry, added } = await lateFirstWrite(place)
    assert.ok(toldToRetry, `${place.shape}: the retry is offered (${first.status} ${first.text.slice(0, 200)})`)
    assert.equal(added, place.once || 1, `${place.shape}: the retry and the late write save the request once`)
  }
}

/** The upload Durable Object is its own isolate, outside the request's scope, and writes the file row itself. */
async function lostAnswerInUpload() {
  const world = await bootBackendWorld({ backend: 'turso', seed: false })
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      if (/INSERT INTO file_assets/.test(String(init?.body))) world.server.next({ drop: 'before' })
      return realFetch(url, init)
    }
    const answer = await durableUpload(world)
    const text = await answer.text()
    assert.equal(answer.status, 503, text.slice(0, 200))
    assert.equal(JSON.parse(text).code, 'write_outcome_unknown')
  } finally {
    globalThis.fetch = realFetch
    world.close()
  }
}

/** The job writers outside a request: a lost answer is thrown back to the queue, never recorded as the job's failure. */
function lostAnswerInImportJobs() {
  const engine = source('lib/importEngine.ts')
  // A file with too many rows is refused before anything is written: no answer of the database is lost there.
  const writers = [...engine.matchAll(/await markJobFailed\(db, jobId, (?!IMPORT_FILE_TOO_LONG\))/g)].map((match) => engine.slice(0, match.index).split('} catch (error) {').at(-1))
  assert.ok(writers.length >= 2, `${writers.length} job writers`)
  for (const guard of writers) assert.match(guard, /if \([^\n]*\.code === 'outcome_unknown'[^\n]*\) throw error/, 'an import job is not failed on a lost answer')
}

/** F9: the inventory check page knows its own codes, not the driver's. */
async function inventoryCheckCodes() {
  const world = await bootBackendWorld({ backend: 'turso', seed: false })
  const real = console.error
  console.error = () => {}
  try {
    for (const [message, code, expected] of [
      [`SQLite error: no such column: sales.${PLANTED}`, 'SQLITE_ERROR', 'inventory_check_unavailable'],
      ['the database is blocked', 'BLOCKED', 'database_usage_limit'],
    ]) {
      const realFetch = globalThis.fetch
      globalThis.fetch = async (url, init) => {
        if (/inventory_check/.test(String(init?.body))) world.server.next({ echo: message, code })
        return realFetch(url, init)
      }
      const answer = await world.send('GET', '/api/inventory-checks/sessions')
      globalThis.fetch = realFetch
      assert.equal(answer.json?.code, expected, `${answer.status} ${answer.text.slice(0, 200)}`)
      assert.equal(answer.status, 503)
      if (code === 'BLOCKED') assert.equal(answer.json.error, require('../../frontend/src/lang/en.json').database_usage_limit)
    }
  } finally {
    console.error = real
    world.close()
  }
}

async function main() {
  await inventoryCheckCodes()
  console.log('PASS the inventory check answers codes its page knows')

  await lostAuditRowLeavesATrace()
  console.log('PASS a lost audit row is logged with the request id and no customer data; the request still succeeds')

  await lateFirstWrites()
  console.log('PASS a write that arrives late saves once: the retry is offered only where the server recognises it')

  await lostAnswerInUpload()
  console.log('PASS a lost answer in the upload Durable Object is reported as unknown')
  lostAnswerInImportJobs()
  console.log('PASS an import job hands a lost answer back to the queue')
  await lostAnswerEverywhere()
  console.log(`PASS ${LOST_ANSWER_PLACES.length} places answer "outcome unknown" when a write's answer is lost`)

  await noUnknownDatabaseText()
  console.log('PASS a server text of unknown wording is withheld; application refusals are as on D1')

  await noDatabaseText()
  console.log('PASS no answer to a signed-in user carries database text, live or stored')

  const turso = await entryPoints({})
  assert.equal(turso.poisoned, 0, 'the D1 binding was never used')
  assert.equal(turso.uploaded, true, 'the Durable Object finished')
  assert.equal(turso.assets, 1, 'its row is in Turso')
  assert.ok(turso.uploadPipelines >= 2 && turso.pipelines > 150, `${turso.pipelines} requests to Turso`)
  assert.deepEqual(turso.errors, [])
  console.log(`PASS ${turso.answers.length} routes, a queue job, a cron tick and the Durable Object ran on Turso (${turso.pipelines} requests); D1 was never used`)

  const reverted = await entryPoints(mutate('durable-objects/syncUploadSession.ts', 'getDb(guardEnvDatabases(this.env))', 'getDb(this.env)'))
  assert.ok(reverted.poisoned > 0 && reverted.uploaded !== true && reverted.assets === 0, `control: ${JSON.stringify({ poisoned: reverted.poisoned, uploaded: reverted.uploaded })}`)
  console.log('PASS with the Durable Object fix reverted the upload uses the D1 binding and is caught')

  const restoreWorld = await bootBackendWorld({ backend: 'turso', seed: false })
  try {
    const rows = await backupRestore(restoreWorld)
    assert.deepEqual([restoreWorld.poisonedUses, restoreWorld.errors], [[], []])
    console.log(`PASS a backup export and a restore of ${rows} rows ran on Turso; D1 was never used`)
  } finally {
    restoreWorld.close()
  }

  await lostAnswer()
  console.log('PASS a lost answer to a stock write says "retry the same request", and the retry saves nothing twice')

  await simultaneousSales()
  console.log('PASS two and ten sales that find the database busy wait their turn; none is saved twice')

  await refusals()
  console.log(`PASS ${UNUSABLE.length} unusable settings refuse every request with a 503; D1 and Turso are not touched`)

  await noLeak()
  console.log('PASS no response, log line or error report carries the token, the address, the header or a bound customer name')
  console.log('\nall checks passed')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
