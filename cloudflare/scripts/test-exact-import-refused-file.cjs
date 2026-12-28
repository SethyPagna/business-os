'use strict'
// A file that the app itself refuses while it is written ends with the reason of the refusal, at the first try. Only a fault
// that may pass (the database did not answer) is tried again, and only that one ends as "not a problem with your file".
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const HEAD = 'name,barcode,selling_price_usd,cost_price_usd,stock_quantity,branch'
const REPLACE = { type: 'products', policy: { import_mode: 'replace_all' } }

/** The queue as Cloudflare runs it: a message that asks for it comes back, six times at most, then it goes to the last queue. */
async function deliver(s, w) {
  const tries = {}
  while (s.imports.messages.length) {
    const body = s.imports.messages.shift()
    for (let attempt = 1; ; attempt += 1) {
      let again = false
      const live = w.live()
      const send = (queue) => live.worker.queue({
        queue, messages: [{ id: `${body.jobId}-${attempt}`, timestamp: new Date(), attempts: attempt, body, ack() {}, retry() { again = true } }], ackAll() {}, retryAll() {},
      }, { ...live.env, IMPORT_QUEUE: { send: async (message) => { s.imports.messages.push(message) } } }, { waitUntil: (work) => { work?.catch?.(() => {}) }, passThroughOnException() {} })
      await send('business-os-import')
      tries[body.kind] = Math.max(tries[body.kind] ?? 0, attempt)
      if (!again) break
      if (attempt === 6) { await send('business-os-import-dlq'); break }
    }
  }
  return tries
}
async function applied(s, w, file) {
  const id = await s.imports.prepare(file)
  let body = {}
  for (let ask = 0; ask < 3; ask += 1) {
    const answer = await s.call('POST', `/api/import-jobs/${id}/approve`, body)
    if (answer.status === 200) break
    assert.ok(answer.status === 409 && answer.json.confirm, JSON.stringify(answer.json))
    body = { ...body, ...answer.json.confirm }
  }
  const tries = await deliver(s, w)
  return { tries, job: w.row('SELECT status, phase, last_error, finished_at FROM import_jobs WHERE id=?', id) }
}
const others = (w, ...without) => w.rows('SELECT name, barcode, selling_price_usd AS price FROM products WHERE is_active=1 ORDER BY id')
  .filter((product) => !without.includes(product.name)).map((product) => `"${product.name}",${product.barcode},${product.price},,,`).join('\n')

// Two shops, Paid and Free. A red case in the first one does not hide the second.
const red = (error) => { console.error(error); process.exitCode = 1 }
runImportCases({
  async 'Replace the catalog without a product that has stock: the reason stays, at the first try'(s, w) {
    // The products are older than the import: one that was written in the same second counts as made by it.
    w.exec("UPDATE products SET updated_at='2026-12-01 01:00:00'")
    const { tries, job } = await applied(s, w, { ...REPLACE, csv: `${HEAD}\n${others(w, 'Night Cream')}\n` })
    assert.deepEqual([tries.apply, job.status], [1, 'failed'], JSON.stringify(job))
    assert.match(job.last_error, /Products with stock cannot be removed/)
    assert.ok(job.finished_at, 'the import has ended')
  },
  async 'Replace the catalog with a row that cannot be read: the reason stays, and the state that goes with it'(s, w) {
    const { tries, job } = await applied(s, w, { ...REPLACE, csv: `${HEAD}\n${others(w)}\nBody Oil,8850000999,many,,,\n` })
    assert.deepEqual([tries.apply, job.status, job.phase], [1, 'failed', 'replace_all_refused'], JSON.stringify(job))
    assert.match(job.last_error, /Start a corrected replacement import to finish/)
  },
  async 'a fault that may pass is tried again, and ends as before'(s, w) {
    const id = await s.imports.prepare({ ...REPLACE, csv: `${HEAD}\n${others(w)}\n` })
    assert.equal((await s.call('POST', `/api/import-jobs/${id}/approve`, {})).status, 200)
    w.exec('ALTER TABLE import_job_source_rows RENAME TO import_job_source_rows_away')
    const tries = await deliver(s, w)
    const job = w.row('SELECT status, last_error, finished_at FROM import_jobs WHERE id=?', id)
    assert.deepEqual([tries.apply, job.status], [6, 'failed'], JSON.stringify(job))
    assert.match(job.last_error, /not a problem with your file\)\. Safe to retry/)
    assert.ok(job.finished_at)
  },
}).catch(red).then(() => runImportCases({
  async 'Free: a stock sheet with more actions than fit is told to be split, at the first try'(s, w) {
    // Every day one piece more on the shelf: 61 stock-ins, and Free takes 60 in one counted sheet.
    const day = (index) => new Date(Date.UTC(2026, 9, 1 + index)).toISOString().slice(0, 10)
    const rows = Array.from({ length: 61 }, (_, index) => `${day(index)},Night Cream,8850000105,,${1000 + index},9.8755,Supplier One`)
    const id = await s.imports.prepare({ type: 'stock_actions', policy: { stock_action_mode: 'reconcile' }, csv: `date,name,barcode,action,shop,cost_price,supplier\n${rows.join('\n')}\n` })
    const answer = await s.call('POST', `/api/import-jobs/${id}/approve`, { confirm_stock_actions: true })
    const tries = answer.status === 200 ? await deliver(s, w) : {}
    const job = w.row('SELECT status, last_error FROM import_jobs WHERE id=?', id)
    assert.match(job.last_error ?? '', /split it into files of at most \d+/, JSON.stringify([answer.json, tries, job]))
    assert.ok((tries.apply ?? 1) === 1 && (tries.analyze ?? 1) === 1)
  },
}, { bindings: { PLAN_TIER: 'free' } })).catch(red).then(() => { if (!process.exitCode) console.log('PASS exact import, a refused file keeps its reason') })
