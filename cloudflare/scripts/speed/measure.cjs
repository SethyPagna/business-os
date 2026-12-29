'use strict'
// Measures the speed Worker from outside. Every time, trip count and database time comes from the Worker itself, so the
// distance of this machine does not count. Only counts, times and fixed codes are printed or written.
//   SPEED_URL, SPEED_KEY, SPEED_PASSWORD   the Worker of this run (made in the workflow)
//   SPEED_BACKEND=turso|d1                 which database that deployment uses; names the results
//   SPEED_RESULTS_DIR                      where <backend>.json and .txt are written
//   node scripts/speed/measure.cjs           measure      node scripts/speed/measure.cjs compare   Turso beside D1
const fs = require('node:fs')
const path = require('node:path')
const { products, deviceOf, ADMIN_ID, CLERK_IDS, KHMER } = require('./shop.cjs')

/** How much of each is asked. */
const COUNTS = { ping: 200, sale: 100, stockIn: 10, tillSeconds: 120, salesPerTill: 60, search: 100, stockSession: 20, shiftClose: 3, dashboard: 10, report: 5 }
/** Turso rows of one run, what the fill writes included: 3,000,000 read and 100,000 written. */
const CAPS = { read: 3_000_000, written: 100_000 }
const KHR = 4000

const at = (sorted, share) => (sorted.length ? sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] : null)
const summary = (values) => { const sorted = [...values].sort((a, b) => a - b); return { median: at(sorted, 0.5), p95: at(sorted, 0.95), max: at(sorted, 1) } }

/** The stock-moving requests of one run, so that what must hold at the end can be worked out. */
const newBook = () => ({ sold: 0, received: 0, saved: [], refusals: {}, unknownWrites: 0 })

/** A server's code is printed only when it looks like one. */
const codeText = (code) => (typeof code === 'string' && /^[a-z0-9_]{1,60}$/.test(code) ? code : 'no code')

/**
 * send(method, path, { body, cookie, deviceId }) -> { status, json, speed: [trips, read, written, dbMs, ms], timing, cookies }.
 * `origin` is the address the app sees (admin.<host>).
 */
async function measure({ send, origin, password, backend, counts = COUNTS, caps = CAPS, say = console.log, runId = Date.now().toString(36) }) {
  const samples = new Map()
  const spent = { read: 0, written: 0 }
  const book = newBook()
  const notMeasured = []
  // The caps are Turso's; D1's rows cost this run nothing to speak of.
  const capped = () => backend === 'turso' && (spent.read >= caps.read || spent.written >= caps.written)
  let sequence = 0
  const key = (label) => `speed-${runId}-${label}-${++sequence}`

  /** One request. A label records it; a refused one is listed with its code. */
  async function ask(label, method, url, options = {}) {
    const answer = await send(method, url, options)
    const [trips, read, written, databaseMs, ms] = answer.speed
    // D1 has no trip counter here: the app's own timing header says how often it asked, and how long the database took.
    const d1 = /d1;dur=([\d.]+);desc="rr=(\d+) rw=(\d+)[^"]*", d1n;desc="(\d+)"/.exec(answer.timing || '')
    const one = backend === 'd1' && d1
      ? { ms, trips: Number(d1[4]), databaseMs: Number(d1[1]), read: Number(d1[2]), written: Number(d1[3]) }
      : { ms, trips: backend === 'd1' ? null : trips, databaseMs: backend === 'd1' ? null : databaseMs, read, written }
    spent.read += one.read
    spent.written += one.written
    const ok = answer.status >= 200 && answer.status < 300
    if (label) {
      if (!samples.has(label)) samples.set(label, { ok: [], refused: {} })
      const into = samples.get(label)
      if (ok) into.ok.push(one)
      else {
        const code = `${answer.status} ${codeText(answer.json?.code)}`
        into.refused[code] = (into.refused[code] ?? 0) + 1
      }
    }
    return { ...answer, ok }
  }

  async function signIn(userId, deviceId) {
    const answer = await ask(userId === ADMIN_ID ? 'sign-in (administrator)' : 'sign-in (clerk)', 'POST', '/api/auth/login', { body: { username: `speed_${userId}`, password, organizationId: organization, deviceId, deviceName: 'Speed' }, cookie: '' })
    return { id: userId, answer, cookie: answer.cookies }
  }

  const bootstrap = await ask(null, 'GET', '/api/organizations/bootstrap', { cookie: '' })
  const organization = bootstrap.json?.organization?.id ?? bootstrap.json?.id
  if (!bootstrap.ok || !organization) throw new Error(`no organization: ${bootstrap.status}`)
  const admin = await signIn(ADMIN_ID)
  if (!admin.answer.ok || !admin.cookie) throw new Error(`the administrator could not sign in: ${admin.answer.status} ${admin.answer.json?.code ?? ''}`)

  for (let i = 0; i < counts.ping && !capped(); i += 1) await ask('SELECT 1 (one trip)', 'GET', '/__speed/ping')

  // Known devices are let in at once; an unknown one waits for approval.
  const clerks = []
  for (const id of CLERK_IDS) clerks.push(await signIn(id, deviceOf(id)))
  const stranger = await signIn(CLERK_IDS[0], 'speed-device-nobody-knows')
  const devices = {
    known: clerks.filter((clerk) => clerk.answer.ok && !clerk.answer.json?.deviceApprovalRequired && clerk.cookie).length,
    knownOf: clerks.length,
    unknownWaits: stranger.answer.json?.deviceApprovalRequired === true,
  }
  if (devices.known !== clerks.length) throw new Error(`a clerk with a known device could not sign in: ${clerks.map((clerk) => `${clerk.answer.status} ${clerk.answer.json?.deviceStatus ?? clerk.answer.json?.code ?? ''}`).join(', ')}`)

  const before = (await ask(null, 'GET', '/__speed/totals')).json
  const all = products()

  const openShift = async () => ask('shift open', 'POST', '/api/shifts/open', { cookie: clerks[0].cookie, body: { branch_id: 1, opening_float_usd: 10, opening_float_khr: 0 } })
  const closeShift = async (shift) => ask('shift close', 'POST', '/api/shifts/close', { cookie: clerks[0].cookie, body: { shift_id: shift.id, expected_revision: shift.revision, branch_id: 1, client_request_id: key('close'), closing_counted_usd: 100, closing_counted_khr: 40000 } })
  const opened = await openShift()
  if (!opened.ok) throw new Error(`no shift: ${opened.status} ${opened.json?.code ?? ''}`)

  /** A sale as the till sends it, paid in cash; `lines` products starting at `from`. */
  async function sell(label, clerk, from, lines) {
    const id = key('sale')
    const items = Array.from({ length: lines }, (_, i) => {
      const item = all[(from + i) % all.length]
      return { product_id: item.id, quantity: 1, branch_id: 1, batch_id: item.batch, client_line_key: `${id}-l${i}`, pricing_source: 'selling',
        pricing_quote: { gross_usd: item.price, product_discount_usd: 0, manual_discount_usd: 0, total_usd: item.price, total_khr: item.price * KHR } }
    })
    const total = items.reduce((sum, item) => sum + item.pricing_quote.total_usd, 0)
    const body = { branch_id: 1, money_precision_version: 1, sale_status: 'completed', exchange_rate: KHR, payment_currency: 'USD', client_request_id: id,
      offline_owner: { version: 1, actor_id: clerk.id, organization_id: organization, authority: origin, runtime: 'cloudflare-workers' },
      payment_details: [{ method: 'Cash', amount_usd: total, amount_khr: 0 }], payment_method: 'Cash', amount_paid_usd: total, amount_paid_khr: 0, items }
    let answer = await ask(label, 'POST', '/api/sales', { cookie: clerk.cookie, body })
    if (answer.status === 409 && answer.json?.code === 'sale_header_quote_conflict') answer = await ask(label, 'POST', '/api/sales', { cookie: clerk.cookie, body: { ...body, expected_header_quote: answer.json.header_quote } })
    if (answer.ok) { book.saved.push(id); book.sold += lines } else {
      const code = `${answer.status} ${codeText(answer.json?.code)}`
      book.refusals[code] = (book.refusals[code] ?? 0) + 1
    }
    return answer
  }

  for (let i = 0; i < counts.sale && !capped(); i += 1) await sell('sale, 3 lines', clerks[0], i * 3, 3)

  for (let i = 0; i < counts.stockIn && !capped(); i += 1) {
    const lines = Array.from({ length: 24 }, (_, line) => ({ key: `k${line}`, wire: 'adjust', body: { productId: all[(i * 24 + line) % all.length].id, branchId: 1, quantity: 2, type: 'add', reason: 'Stock in', unitCostUsd: 2, supplierName: 'Speed supplier', client_request_id: key('stock-in') } }))
    const answer = await ask('Fast Stock In, 24 lines', 'POST', '/api/inventory/fast-stock-in/commit', { cookie: admin.cookie, body: { lines } })
    const results = answer.json?.results ?? []
    book.received += 2 * results.filter((result) => result.ok).length
    for (const result of results.filter((one) => !one.ok)) {
      const code = `stock-in line ${codeText(result.code)}`
      book.refusals[code] = (book.refusals[code] ?? 0) + 1
    }
  }

  const session = async (label, from) => {
    const [year, month, day] = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10).split('-')
    const answer = await ask(label, 'POST', '/api/inventory/sessions', { cookie: admin.cookie, body: { client_request_id: key('session'), mode: 'stock_in',
      defaults: { supplier_name: 'Speed supplier', branch_id: 1, received_date: `${day}/${month}/${year}` },
      items: Array.from({ length: 20 }, (_, line) => ({ line_id: `l-${line}`, kind: 'receive', product_id: all[(from + line) % all.length].id, quantity: 3, unit_cost_usd: 2 })) } })
    if (answer.ok) book.received += 60
    return answer
  }

  // Four tills sell at once while a stock session runs beside them; each till sells from all the same products.
  const tills = { sold: 0, seconds: 0 }
  if (!capped() && counts.tillSeconds) {
    const started = Date.now()
    const end = started + counts.tillSeconds * 1000
    const savedBefore = book.saved.length
    let done = false
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
    // The tills keep one beat, so that each round all four sell at the same moment and the sales last the whole time.
    const beat = (counts.tillSeconds * 1000) / counts.salesPerTill
    const till = async (clerk, number) => {
      for (let i = 0; i < counts.salesPerTill && !capped(); i += 1) {
        await wait(started + i * beat - Date.now())
        if (Date.now() >= end) break
        await sell('sale, four tills at once', clerk, number * 7 + i * 3, 1 + (i % 3))
      }
    }
    const beside = async () => {
      for (let i = 0; !done && !capped() && i < 3; i += 1) {
        await session('stock session beside the tills', i * 20)
        await wait(counts.tillSeconds * 250)
      }
    }
    const stock = beside()
    await Promise.all(clerks.map(till))
    done = true
    await stock
    tills.sold = book.saved.length - savedBefore
    tills.seconds = Math.round((Date.now() - started) / 100) / 10
  } else notMeasured.push('four tills')

  const texts = Array.from({ length: counts.search }, (_, i) => {
    const item = all[(i * 7) % all.length]
    if (i % 3 === 0) return `${KHMER[i % KHMER.length]} ${item.id}`
    return i % 3 === 1 ? item.barcode : `product ${item.id}`
  })
  for (const text of texts) {
    if (capped()) break
    await ask('till search', 'GET', `/api/products/search?page=1&pageSize=30&query=${encodeURIComponent(text)}&searchMode=smart&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1`, { cookie: clerks[0].cookie })
  }
  let shift = opened.json?.shift
  for (let i = 0; i < counts.shiftClose && shift && !capped(); i += 1) {
    const closed = (await closeShift(shift)).json?.shift
    // One shift a day and branch: the next close is of the same drawer, opened again.
    shift = i + 1 < counts.shiftClose && closed
      ? (await ask('shift reopen', 'POST', `/api/shifts/${closed.id}/reopen`, { cookie: clerks[0].cookie, body: { expected_revision: closed.revision, reason: 'speed measurement' } })).json?.shift
      : null
  }

  const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)
  const year = new Date(Date.parse(`${today}T00:00:00Z`) - 364 * 86400e3).toISOString().slice(0, 10)
  for (let i = 0; i < counts.dashboard && !capped(); i += 1) await ask('dashboard, today', 'GET', `/api/dashboard?startDate=${today}&endDate=${today}`, { cookie: admin.cookie })
  for (let i = 0; i < counts.dashboard && !capped(); i += 1) await ask('dashboard, 365 days', 'GET', `/api/dashboard?startDate=${year}&endDate=${today}`, { cookie: admin.cookie })
  for (let i = 0; i < counts.report && !capped(); i += 1) await ask('report by product, 365 days', 'GET', `/api/reports/grouped?startDate=${year}&endDate=${today}&by=product`, { cookie: admin.cookie })
  // Last, because they write the most: at the row cap only these are cut.
  for (let i = 0; i < counts.stockSession && !capped(); i += 1) await session('stock session, 20 lines', i * 20)

  // Every sale answered as saved is there once, and stock is what was there, less what was sold, plus what came in.
  const after = (await ask(null, 'GET', '/__speed/totals')).json
  const found = new Map()
  for (const sale of after.sales) found.set(sale.id, (found.get(sale.id) ?? 0) + 1)
  const mine = new Set(book.saved)
  const moved = book.received - book.sold
  const check = {
    saved: book.saved.length,
    lost: book.saved.filter((id) => !found.has(id)).length,
    doubled: [...found.values()].filter((n) => n > 1).length,
    notAnswered: [...found.keys()].filter((id) => id.startsWith(`speed-${runId}-`) && !mine.has(id)).length,
    stockOff: [after.branchStock - before.branchStock - moved, after.lotStock - before.lotStock - moved, after.productStock - before.productStock - moved].map((n) => Math.round(n * 1000) / 1000),
    productsApart: after.productsApart,
    refusals: book.refusals,
  }

  if (capped()) notMeasured.push('the rest: the row cap of this run is reached')
  const requests = [...samples].map(([label, one]) => ({
    label, n: one.ok.length, refused: one.refused,
    ms: summary(one.ok.map((s) => s.ms)), trips: summary(one.ok.map((s) => s.trips)), databaseMs: summary(one.ok.map((s) => s.databaseMs)),
    rowsWritten: summary(one.ok.map((s) => s.written)).median,
  }))
  const of = (label) => requests.find((one) => one.label === label)
  const limit = (name, value, most) => ({ name, value, most, met: value === null || value === undefined ? 'not measured' : value <= most ? 'yes' : 'no' })
  const clean = check.saved > 0 && !check.lost && !check.doubled && !check.notAnswered && check.stockOff.every((n) => n === 0) && !check.productsApart && !Object.keys(check.refusals).length
  const limits = [
    limit('a trip, median ms (Worker time of SELECT 1)', of('SELECT 1 (one trip)')?.ms.median, 10),
    limit('sale of 3 lines, 95 of 100 ms', of('sale, 3 lines')?.ms.p95, 999),
    limit('Fast Stock In with 24 lines, 95 of 100 ms', of('Fast Stock In, 24 lines')?.ms.p95, 2999),
    { name: 'no sale lost, doubled or refused, and stock fits', met: clean ? 'yes' : 'no' },
  ]
  const result = { backend, requests, tills, check, devices, limits, rows: spent, notMeasured }
  say(textOf(result))
  return result
}

const pair = (one) => `${one.median ?? '-'} / ${one.p95 ?? '-'}`
function textOf(result) {
  return [
    // The largest value beside the others: an answer served from a cache then shows as one.
    `${result.backend}: request | answered | Worker ms median / 95 / max | trips median / max | database ms median / 95 | rows written | refused`,
    ...result.requests.map((one) => `${one.label} | ${one.n} | ${pair(one.ms)} / ${one.ms.max ?? '-'} | ${one.trips.median ?? '-'} / ${one.trips.max ?? '-'} | ${pair(one.databaseMs)} | ${one.rowsWritten ?? '-'} | ${Object.entries(one.refused).map(([code, n]) => `${n} x ${code}`).join(', ') || 'none'}`),
    `four tills: ${result.tills.sold} sales in ${result.tills.seconds} s`,
    `after: ${result.check.saved} sales answered as saved, ${result.check.lost} lost, ${result.check.doubled} doubled, ${result.check.notAnswered} saved but not answered; stock off by ${result.check.stockOff.join(' / ')} (branch / lots / products); ${result.check.productsApart} products where branch and lots differ`,
    `refusals: ${Object.entries(result.check.refusals).map(([code, n]) => `${n} x ${code}`).join(', ') || 'none'}`,
    `known devices: ${result.devices.known} of ${result.devices.knownOf} signed in at once; an unknown device waits: ${result.devices.unknownWaits ? 'yes' : 'no'}`,
    ...result.limits.map((one) => `limit: ${one.name}${one.most === undefined ? '' : ` at most ${one.most}: ${one.value ?? '-'}`} -> ${one.met}`),
    `rows: ${result.rows.read} read, ${result.rows.written} written${result.notMeasured.length ? `; not measured: ${result.notMeasured.join('; ')}` : ''}`,
  ].join('\n')
}

/** "Turso x times D1", request by request, from the two result files. */
function compare(turso, d1) {
  const times = (a, b) => (a != null && b ? Math.round((a / b) * 10) / 10 : '-')
  return ['request | Turso ms median / 95 | D1 ms median / 95 | Turso x D1 (median, 95)',
    ...turso.requests.map((one) => {
      const other = d1.requests.find((two) => two.label === one.label)
      return `${one.label} | ${pair(one.ms)} | ${other ? pair(other.ms) : '-'} | ${times(one.ms.median, other?.ms.median)}, ${times(one.ms.p95, other?.ms.p95)}`
    })].join('\n')
}

/** `send` over HTTP to the deployed Worker. */
function httpSend(base, speedKey, origin) {
  return async (method, url, { body, cookie, deviceId } = {}) => {
    const response = await fetch(`${base}${url}`, { method, redirect: 'manual', signal: AbortSignal.timeout(120_000),
      headers: { 'x-speed-key': speedKey, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin, ...(cookie ? { cookie } : {}), ...(deviceId ? { 'x-device-id': deviceId } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).catch(() => null)
    if (!response) return { status: 0, json: { code: 'no_answer' }, speed: [0, 0, 0, 0, 0], timing: '', cookies: '' }
    return answerOf(response)
  }
}

async function answerOf(response) {
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  const speed = String(response.headers.get('x-speed') || '0,0,0,0,0').split(',').map(Number)
  const cookies = (response.headers.getSetCookie?.() ?? []).map((one) => one.split(';')[0]).join('; ')
  return { status: response.status, json, speed, timing: response.headers.get('server-timing') || '', cookies }
}

async function main() {
  const folder = process.env.SPEED_RESULTS_DIR
  const file = (name) => path.join(folder, name)
  const summaryTo = (text) => { if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\`\`\`\n${text}\n\`\`\`\n`) }
  if (process.argv[2] === 'compare') {
    const [turso, d1] = ['turso', 'd1'].map((name) => JSON.parse(fs.readFileSync(file(`${name}.json`), 'utf8')))
    const text = compare(turso, d1)
    console.log(text)
    fs.writeFileSync(file('compare.txt'), `${text}\n`)
    return summaryTo(text)
  }
  const base = String(process.env.SPEED_URL || '').replace(/\/+$/, '')
  const { SPEED_KEY: speedKey, SPEED_PASSWORD: password, SPEED_BACKEND: backend } = process.env
  if (!base || !speedKey || !password || !['turso', 'd1'].includes(backend)) throw new Error('SPEED_URL, SPEED_KEY, SPEED_PASSWORD and SPEED_BACKEND are needed')
  const host = new URL(base)
  const origin = `${host.protocol}//admin.${host.host}`
  // The run's caps cover filling the test database too: what that wrote is taken off.
  const filled = backend === 'turso' && process.env.SPEED_FILLED ? JSON.parse(fs.readFileSync(process.env.SPEED_FILLED, 'utf8')).report.totals : null
  const caps = filled ? { read: CAPS.read - filled.rowsRead - filled.chargedRead, written: CAPS.written - filled.rowsWritten - filled.chargedWritten } : CAPS
  const result = await measure({ send: httpSend(base, speedKey, origin), origin, password, backend, caps })
  if (folder) {
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(file(`${backend}.json`), JSON.stringify(result, null, 1))
    fs.writeFileSync(file(`${backend}.txt`), `${textOf(result)}\n`)
  }
  summaryTo(textOf(result))
}

module.exports = { measure, compare, answerOf, textOf, COUNTS, CAPS }

// A message of fetch could carry the address, so only the message of our own checks is printed.
if (require.main === module) main().catch((error) => { console.log(`stopped: ${String(error.message).split('\n')[0].replace(/https?:\/\/\S+/g, '[address]').slice(0, 200)}`); process.exitCode = 1 })
