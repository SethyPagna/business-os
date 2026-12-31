'use strict'
// The files a shop loads (stock to add, take off or set; prices; new products; the stock sheet; the count of a day), sent the way the windows send them, on the shop of
// harness/exact-shop.cjs. The Worker's queue is a list here: each message is handed to the Worker's own queue handler, tried again as often as the real queue would, then
// given to the handler for messages that never succeeded. A file can be stopped part way and started again with Retry.
const TRIES = 6 // the first delivery and the five retries of wrangler.toml (max_retries)

function importQueue() {
  const waiting = []
  return { waiting, binding: { send: async (body) => { waiting.push({ body, attempts: 1 }) }, sendBatch: async (list) => { for (const { body } of list) waiting.push({ body, attempts: 1 }) } } }
}

/** Gives the shop its files. `queue` is the one bound to the Worker of this run. */
function addFiles(shop, queue) {
  const { world } = shop
  const cell = (value) => { const text = String(value ?? ''); return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text }
  shop.csv = (head, rows) => [head.join(','), ...rows.map((row) => head.map((name) => cell(row[name])).join(','))].join('\n') + '\n'
  shop.job = (id) => world.row('SELECT id,type,status,phase,processed_rows,failed_rows,last_error,total_rows FROM import_jobs WHERE id=?', id)
  shop.jobRows = (id, phase = 'analyze') => world.rows('SELECT row_number,action,result_json FROM import_job_rows WHERE job_id=? AND phase=? ORDER BY row_number', id, phase)
    .map((row) => { const result = JSON.parse(row.result_json || '{}'); return { row: row.row_number, action: row.action, message: result.message, data: result.data } })

  /** Hands over every waiting message until none is left. */
  shop.drain = async () => {
    for (let turn = 0; queue.waiting.length; turn += 1) {
      if (turn > 400) throw new Error('the queue never empties')
      const message = queue.waiting.shift()
      const live = world.live()
      const waits = []
      let verdict = 'ack'
      const one = { id: String(turn), timestamp: new Date(), attempts: message.attempts, body: message.body, ack() { verdict = 'ack' }, retry() { verdict = 'retry' } }
      const name = message.dead ? 'business-os-import-dlq' : 'business-os-import'
      try { await live.worker.queue({ queue: name, messages: [one], ackAll() { verdict = 'ack' }, retryAll() { verdict = 'retry' } }, live.env, { waitUntil: (p) => { waits.push(Promise.resolve(p).catch(() => {})) }, passThroughOnException() {} }) } catch { verdict = 'retry' }
      while (waits.length) await waits.shift()
      if (verdict === 'retry' && !message.dead) queue.waiting.push(message.attempts < TRIES ? { ...message, attempts: message.attempts + 1 } : { ...message, dead: true })
    }
  }

  const approve = async (id, as) => {
    // A row that an earlier file wrote already is left out and shown. Here it is new goods that look the same, so the person answers "write again" before confirming.
    if (shop.jobRows(id).some((row) => /^Already written by the import of/.test(row.message ?? ''))) {
      const answer = await shop.call('POST', `/api/import-jobs/${id}/approve`, { confirm_stock_actions: true, write_again: true }, { as })
      if (answer.status !== 409) return answer
      await shop.drain()
    }
    for (let turn = 0; turn < 3 && shop.job(id).status === 'awaiting_review'; turn += 1) {
      const press = (more) => shop.call('POST', `/api/import-jobs/${id}/approve`, { confirm_stock_actions: true, ...more }, { as })
      let answer = await press()
      // Products that will have none left are listed, and the person confirms that list.
      if (answer.json?.code === 'import_stock_to_zero') answer = await press(answer.json.confirm)
      if (answer.status !== 200) return answer
      await shop.drain()
    }
    return null
  }
  /**
   * One file from the first request to the last. `stopAt`: the database refuses the n-th stock movement of this file, every time it is tried, until the file has given up;
   * then `whenStopped` runs, the fault is gone, and Retry is pressed.
   */
  shop.file = async ({ type, policy, csv, as = shop.as, stopAt = 0, whenStopped }) => {
    const made = await shop.call('POST', '/api/import-jobs', { type, policy }, { as })
    if (made.status !== 200) return made
    const id = made.json.job.id
    const form = new FormData()
    form.append('file', new File([csv], 'file.csv', { type: 'text/csv' }))
    const sent = await world.send('POST', `/api/import-jobs/${id}/csv`, undefined, { form, as })
    if (sent.status !== 200) return { ...sent, id }
    const started = await shop.call('POST', `/api/import-jobs/${id}/start`, {}, { as })
    if (started.status !== 200) return { ...started, id }
    await shop.drain()
    let stopped = false
    if (stopAt) {
      const base = world.row('SELECT COUNT(*) AS n FROM inventory_movements').n
      world.exec(`CREATE TRIGGER exact_stop BEFORE INSERT ON inventory_movements WHEN (SELECT COUNT(*) FROM inventory_movements)>=${base + stopAt - 1} BEGIN SELECT RAISE(ABORT,'stopped for the test'); END`)
    }
    let refused = await approve(id, as)
    if (stopAt) {
      world.exec('DROP TRIGGER exact_stop')
      if (!refused && !/^completed/.test(shop.job(id).status)) {
        stopped = true
        if (whenStopped) await whenStopped(shop.job(id))
        const again = await shop.call('POST', `/api/import-jobs/${id}/retry`, {}, { as })
        if (again.status !== 200) refused = again
        else { await shop.drain(); refused = await approve(id, as) }
      }
    }
    if (refused) return { ...refused, id, stopped }
    const job = shop.job(id)
    return { status: 200, id, job, stopped, text: JSON.stringify(job), json: { job } }
  }

  const today = () => new Date(Date.now() + world.clockMs + 7 * 3600e3).toISOString().slice(0, 10)
  const BRANCH = () => new Map(world.rows('SELECT id,name FROM branches').map((row) => [row.id, row.name]))
  const product = (id) => world.row('SELECT * FROM products WHERE id=?', id)
  /** action: add, remove or set; rows: [{ product, branch, quantity, cost }]. */
  shop.stockFile = (action, rows, options = {}) => {
    const names = BRANCH()
    const head = ['sku', 'name', 'quantity', ...(action === 'add' ? ['unit_cost_usd'] : []), 'branch_name']
    return shop.file({ type: 'inventory', policy: { inventory_action: action }, csv: shop.csv(head, rows.map((row) => { const p = product(row.product); return { sku: p.sku, name: p.name, quantity: row.quantity, unit_cost_usd: row.cost, branch_name: names.get(row.branch) } })), ...options })
  }
  /** What the products window sends for "Add and update". */
  shop.productFile = (head, rows, options = {}) => shop.file({ type: 'products', policy: { source: 'products_modal', field_rules: {}, import_mode: 'merge' },
    csv: shop.csv([...head, '_field_rules', 'image_conflict_mode'], rows.map((row) => ({ ...row, _field_rules: '{}', image_conflict_mode: 'keep_existing' }))), ...options })
  /** The products window with a file as a person has it: read by the page, then sent. */
  shop.pageFile = async (text, { mode = 'merge', ...options } = {}) => shop.file({ type: 'products', policy: { source: 'products_modal', field_rules: {}, import_mode: mode }, csv: (await import('./exact-page-files.mjs')).uploadText(text, mode), ...options })
  /** The file the products page saves for these products; branchId: the list was filtered to one branch. */
  shop.exported = async (options = {}) => {
    const products = world.rows('SELECT * FROM products WHERE is_active=1 ORDER BY id').map((row) => ({ ...row, branch_stock: world.rows('SELECT s.branch_id,b.name AS branch_name,s.quantity FROM branch_stock s JOIN branches b ON b.id=s.branch_id WHERE s.product_id=? ORDER BY s.branch_id', row.id) }))
    return (await import('./exact-page-files.mjs')).exportText(products, options)
  }
  /** The stock sheet. mode: direct (the figures are changes) or reconcile (the figures are counts); rows: [{ product, action, shop, warehouse, cost }]. */
  shop.stockSheet = (mode, rows, options = {}) => shop.file({ type: 'stock_actions', policy: { source: 'stock_action_modal', stock_action_mode: mode, auto_approve: true },
    csv: shop.csv(['date', 'name', 'barcode', 'action', 'shop', 'warehouse', 'selling_price', 'cost_price', 'supplier'], rows.map((row) => { const p = product(row.product); return { date: today(), name: p.name, barcode: p.barcode, action: row.action, shop: row.shop, warehouse: row.warehouse, cost_price: row.cost, supplier: row.cost === undefined ? '' : 'Supplier One' } })), ...options })
  /** The count of today: rows: [{ product, branch, count }]. */
  shop.dayCount = async (rows, options = {}) => {
    const names = BRANCH()
    const read = await shop.call('POST', '/api/inventory/dated-stock-count/resolve', { rows: rows.map((row, i) => ({ rowNumber: i + 1, date: today(), branchName: names.get(row.branch), sku: product(row.product).sku, barcode: product(row.product).barcode, productName: product(row.product).name, count: row.count })) }, options)
    if (read.status !== 200) return read
    return shop.call('POST', '/api/inventory/dated-stock-count/apply', { entries: read.json.resolved.map((row) => ({ date: row.date, productId: row.productId, branchId: row.branchId, count: row.count })) }, options)
  }
}

module.exports = { importQueue, addFiles }
