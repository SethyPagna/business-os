'use strict'
// File imports on the exact shop (harness/exact-shop.cjs): the same requests the import windows send, with the queue handed
// back by hand, and the stock figures that must agree after any of them. Synthetic data only.
const assert = require('node:assert/strict')
const { createExactShop, SHOP, STORE } = require('./exact-shop.cjs')

async function createImportShop(options = {}) {
  const messages = []
  const queue = { send: async (message) => { messages.push(message) } }
  const shop = await createExactShop({ ...options, bindings: { IMPORT_QUEUE: queue, ...(options.bindings || {}) } })
  const world = shop.world
  // A long file is read in parts: the world's file store answers a byte range with that range, as R2 does.
  const answerRanges = () => {
    const bucket = world.live().env.ASSETS
    const whole = bucket.get
    bucket.get = async (key, options) => {
      const object = await whole(key)
      const range = options?.range
      if (!object || range?.offset === undefined) return object
      const bytes = bucket.store.get(key).slice(range.offset, range.length === undefined ? undefined : range.offset + range.length)
      return { ...object, range, body: new Blob([bytes]).stream(), arrayBuffer: async () => bytes.buffer, text: async () => Buffer.from(bytes).toString('utf8') }
    }
  }
  const run = world.run
  world.run = (fn) => run((w) => { answerRanges(); return fn(w) })
  let delivered = 0
  /** Hands every waiting queue message to the Worker, in order. `limit` stops half-way, like a Worker that died. */
  const drain = async (limit = 200) => {
    let count = 0
    while (messages.length && count < limit) {
      const body = messages.shift()
      count += 1; delivered += 1
      const live = world.live()
      await live.worker.queue({
        queue: 'business-os-import', messages: [{ id: String(delivered), timestamp: new Date(), attempts: 1, body, ack() {}, retry() {} }], ackAll() {}, retryAll() {},
      }, { ...live.env, IMPORT_QUEUE: queue }, { waitUntil: (work) => { work?.catch?.(() => {}) }, passThroughOnException() {} })
    }
    return count
  }
  const jobRow = (id) => ({ ...world.row('SELECT id, type, status, processed_rows, failed_rows, warning_count, last_error, policy_json, summary_json FROM import_jobs WHERE id=?', id) })
  const rowsOf = (id, phase) => world.rows('SELECT row_number, action, result_json FROM import_job_rows WHERE job_id=? AND phase=? ORDER BY row_number', id, phase).map((row) => {
    const result = JSON.parse(row.result_json)
    return { line: row.row_number, action: row.action, code: result.code ?? null, message: result.message ?? null, params: result.params ?? null, data: result.data }
  })
  const imports = {
    drain, messages, jobRow, rowsOf,
    /** create + upload + start + analysis. */
    async prepare({ type, policy = {}, csv, as = 'admin', fileName = 'file.csv' }) {
      const made = await shop.call('POST', '/api/import-jobs', { type, policy }, { as })
      assert.equal(made.status, 200, `create: ${JSON.stringify(made.json)}`)
      const id = made.json.job.id
      const form = new FormData()
      form.append('file', new File([csv], fileName, { type: 'text/csv' }))
      const uploaded = await world.send('POST', `/api/import-jobs/${id}/csv`, undefined, { form, as })
      assert.equal(uploaded.status, 200, `csv: ${JSON.stringify(uploaded.json)}`)
      const started = await shop.call('POST', `/api/import-jobs/${id}/start`, {}, { as })
      assert.equal(started.status, 200, `start: ${JSON.stringify(started.json)}`)
      await drain()
      return id
    },
    async approve(id, body = {}, as = 'admin') {
      const answer = await shop.call('POST', `/api/import-jobs/${id}/approve`, body, { as })
      await drain()
      return answer
    },
    /** The whole road; the person confirms whatever the step before applying asks. */
    async run(file, body = {}) {
      const id = await imports.prepare(file)
      let answer = await imports.approve(id, body, file.as)
      for (let ask = 0; ask < 3 && answer.status === 409 && answer.json?.confirm; ask += 1) {
        answer = await imports.approve(id, { ...body, ...answer.json.confirm }, file.as)
      }
      assert.equal(answer.status, 200, `approve: ${JSON.stringify(answer.json)}`)
      return { id, rows: rowsOf(id, 'analyze'), applied: rowsOf(id, 'apply'), job: jobRow(id) }
    },
  }
  shop.imports = imports
  /** Branch stock equals its received dates, and every product total equals its branches. */
  shop.assertLedgers = (label) => {
    const branches = world.rows(`SELECT bs.product_id AS product, bs.branch_id AS branch, bs.quantity AS stock,
      COALESCE((SELECT SUM(b.quantity) FROM branch_batch_stock b JOIN product_batches pb ON pb.id=b.batch_id WHERE pb.variant_product_id=bs.product_id AND b.branch_id=bs.branch_id),0) AS dates
      FROM branch_stock bs`)
    for (const row of branches) assert.ok(Math.abs(row.stock - row.dates) < 1e-9, `${label}: product ${row.product} branch ${row.branch} holds ${row.stock}, its received dates ${row.dates}`)
    const products = world.rows('SELECT p.id AS product, p.stock_quantity AS total, COALESCE((SELECT SUM(quantity) FROM branch_stock WHERE product_id=p.id),0) AS branches FROM products p')
    for (const row of products) assert.ok(Math.abs(row.total - row.branches) < 1e-9, `${label}: product ${row.product} total ${row.total}, its branches ${row.branches}`)
  }
  /** Every stock figure, to compare a start with an end. */
  shop.stockPicture = () => JSON.stringify({
    branches: world.rows('SELECT product_id, branch_id, quantity FROM branch_stock WHERE quantity<>0 ORDER BY 1,2'),
    dates: world.rows(`SELECT pb.variant_product_id AS product, b.branch_id AS branch, substr(pb.received_at,1,10) AS received, SUM(b.quantity) AS quantity
      FROM branch_batch_stock b JOIN product_batches pb ON pb.id=b.batch_id WHERE b.quantity<>0 GROUP BY 1,2,3 ORDER BY 1,2,3`),
    totals: world.rows('SELECT id, stock_quantity FROM products WHERE stock_quantity<>0 ORDER BY id'),
  })
  return shop
}

/** Runs named cases, each on the untouched shop. */
async function runImportCases(cases, options) {
  const shop = await createImportShop(options)
  const only = process.argv.slice(2)
  const failed = []
  try {
    for (const [name, body] of Object.entries(cases)) {
      if (only.length && !only.some((part) => name.includes(part))) continue
      shop.imports.messages.length = 0
      try {
        await shop.world.run(() => body(shop, shop.world))
        console.log(`ok - ${name}`)
      } catch (error) {
        failed.push(name)
        console.log(`FAILED - ${name}\n  ${String(error?.stack || error).split('\n').slice(0, 30).join('\n  ')}`)
      }
    }
  } finally { shop.world.dispose() }
  assert.deepEqual(failed, [], 'failed cases')
}

module.exports = { createImportShop, runImportCases, SHOP, STORE, assert }
